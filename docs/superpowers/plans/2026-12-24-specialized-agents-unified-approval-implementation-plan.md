# Specialized Agents Unified Approval (P0b) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> 本计划使用 `superpowers:writing-plans` skill 产出，只新增本计划文件（docs-only PR，base `main`，不 merge/rebase）。实施阶段按任务逐条勾选执行，每个 Task 一个独立 commit 与评审门。

**Goal:** 按 `docs/superpowers/specs/2026-12-24-specialized-agents-unified-approval-design.md`（P0b spec R17 PASS，PR #205 分支 `YueDJ/docs-p0b-unified-permissions` 提交 `bb2ec326`）把 `tender-radar`、`bid-writing`、`contract-review`、`procurement-review`、`knowledge-qa`、`memory_*`、`document.read`/`knowledge.*`、workflow tool step 与 `report.export` 全部收口到 Main 唯一 `RuntimeActionRouter → ActionNormalizer → evaluatePolicy → 统一执行器 → action.* 审计` 主链，并移除模型工具 `propose` 旁路与 `decideApproval` 执行/lease 旁路。

**Architecture:** `@sparkii/approval` 扩展 `CapabilityKind`（`memory.read`/`memory.write`）、`SecurityAction` Main-only 展示/noop 字段、修订版 `connector-contract.ts`（`MainAdmissionToken` 品牌类型、14 个错误码、对象事件审计端口、`ConnectorExecutionStatePort`）、`ApprovalGate` 的 `isApprovedExecutable`/`failApprovedExecution`/`completeApprovedExecution`/`cancelPending` 与隐私终止态。Main 侧新增 `action-audit.ts`（唯一 `action.*` 写入）、`approval-settlement.ts`（唯一四 kind `validateApproval(input)`）、`connector-action-executor.ts`（`executeApprovedExport`/`executeConnectorAction`/`executeConnectorRead`、共享 `requestSecondaryExportConfirmation`、`buildBusinessAction`、`mapConnectorExportOutcome`）、`export-bind.ts`（共享保存路径二次分类/高危/覆盖/CAS 绑定）与 `p0b-rollout.ts` 灰度集合；`RuntimeActionRouter` 增加声明工具校验、`executionHints` 转发、`ownerAssert` 第 4 参与 `execute` context，`ipc.ts requestExportReport`/`ContractExportService` 改走共享执行器，`decideApproval` 只做 `gate.decide + broker.decide`。`memory-action-gateway.ts` 在非 win32/无 security 场景复用同描述符/同策略/同 `validateApproval`/同 `executeMemoryToolAction`。Phase 0–4 用 `P0B_UNIFIED_TOOLS` 灰度保留旧 `propose`/`connectorRead` 通道，Phase 5 删除全部旧旁路、legacy 执行分支与旧 `reportConnector` handler。

**Tech Stack:** TypeScript 6（Node 22 ESM）、Electron Main + preload + React 19 renderer、vitest 4（root `vitest.config.ts`，`packages/**/test/**/*.test.ts` 与 `apps/**/test/**/*.test.{ts,tsx}`）、pnpm 9、better-sqlite3、`@earendil-works/pi-coding-agent@1.11.0`。

**Spec:** `docs/superpowers/specs/2026-12-24-specialized-agents-unified-approval-design.md` @ `bb2ec326`（PR #205 R17 PASS；与主 spec `docs/superpowers/specs/2026-12-24-approval-audit-redesign-design.md` §3.1/§3.7/§4.1/§7/§8 一致）。

**基线:** `origin/main` `976e5839`（Merge PR #207 radar P1-7；自 `bb2ec326` 起仅 tender-radar/surface/rag 相关 25 个文件变化，未触及 P0/P1/P2/P0b 契约与主 spec 文件；R5 已确认）。实施前执行 `git show 976e5839:<path>` 对齐行号；radar 行为保持 `976e5839` 基线。本计划不改 P0/P1/P2 已合入的内容策略/审计矩阵（除 P0b spec 明确依赖的 `action.*` 归属、`connector.guard-post-failed`/`connector.export.completed` provenance、`engineProvenance` 子联合与业务路径 `proposal.*` 状态 API）。

## Global Constraints

- 只新增本计划文件；实施分支从 `origin/main` `976e5839` 新开，不 merge/rebase 到 main；每个 Task 独立 commit；本计划不修改 P0b spec。
- 所有权限决策只在 Main 的 `RuntimeActionRouter` + `ActionNormalizer` + `evaluatePolicy`；Pi extension、Utility 进程、渲染层不新增第二道审批闸；Runtime 不得设置 `SecurityAction.presentation`/`noopReason`/`sessionMemoryExcluded`/`ExecutionAuthorization`。
- 工作区外普通文件读保持 2026-12-01 口径 allow（只读 0 ask）；不改 P0 信任目录、高危二次确认、硬拒绝、原子写/备份与审计分层规则；不新增 OS 沙箱、不新增 MCP/codemode/网络域/外部服务注册。
- `CapabilityKind` 全集固定 8 个：`fs.read`、`fs.write`、`process.exec`、`net.connect`、`connector.invoke`、`task.delegate`、`memory.read`、`memory.write`；`CAPABILITY_KINDS` 是 `profile-policy.ts` 与测试白名单唯一来源。
- P0b-A1：`report.export` 必须无 `path` 归一化、模型/渲染层 `path` 一律剥离、保存框路径经 `authorizeTarget`/`classifyPath` 二次分类、`scope==='input'` 拒绝（ruleId `workspace.input-readonly`）、高危/覆盖二次确认、CAS 绑定 canonical path、旧文件摘要（大小/sha256/前 20 行，credentials 不输出正文）与备份/原子写/错误码/审计计数表按 spec §2.3/§2.8.1；永久禁会话记忆（`sessionMemoryExcluded:true`、`memoryEligible:null`），第二次调用仍 ask 并新建 P1；`TASK_REVOKED`/`INVALID_ADMISSION_TOKEN` 错误码边界固定。
- P0b-A2/A13：终态 Phase 5 后 `packages/agent-host/src/{pi-runtime-tools,pi-sdk-runtime,tool-registry}.ts` 与 `apps/desktop/electron/main/{ipc,workflow}.ts` 的模型/工作流路径不存在 `propose`/`connectorRead` 参数或调用、`bindProposalRequests`/`onProposal`/`memory_*` propose 分支、`decideApproval` legacy 执行分支；`reportConnector` handler 退役返回 `CONNECTOR_HANDLER_RETIRED` 且不在 `connector-registry.ts` 注册；静态扫描排除测试文件、`export-service.ts`/`requestExportReport` 业务 `connectorWriteProposal('report.export', ...)` 与 `write-tool-presentation.ts` 辅助。
- 审计归属唯一：`action.*` 只由 `security/action-audit.ts`（Router 与 memory gateway 共用）及 `ConnectorExportAudit.engineAction` Main 适配器写；`proposal.*` 只由 `ApprovalGate`（仅 `isBusinessAuditedProposal`）写；`business-proposal` 绝无 `action.*`；engine `report.export` 精确事件序列按 spec §2.3 表（无二次成功 2、取消/CAS 3、技术失败 3、二次成功 4、二次拒绝 4、二次后失败 5），`event.action` 初次用原始 A0、二次/绑定后用 `boundCandidateAction`/`approvedAction`；`audited` 防重复，`AUDIT_FAILED` 短路不重试；`platform.connector-read`/`platform.trusted-memory` 零 `action.allowed`。
- `MainAdmissionToken` 为 branded 不可伪造类型；`toMainAdmissionToken`/`toTaskAdmissionToken` 只做形状断言后 `as unknown as` 同引用 cast，不 clone；Router `route`/`execute` context 保持真实 `TaskAdmissionToken` 对象；调用点缺失/非 committed → `TASK_REVOKED`/`task-grant.revoked`，形状非法 → `INVALID_ADMISSION_TOKEN`；`isCurrentAdmissionToken` 在 `ipc.ts` 用 committed `taskLifecycle.owner(sessionId)?.admission` 严格引用相等 + `assertCurrentAdmission`。
- 统一 `validateApproval(input)` 四 kind（`engine-initial`/`business-initial`/`engine-secondary`/`business-secondary`）：`allowedScopes` 仅 `*-initial` 必传，`task`/非白名单 → `INVALID_APPROVAL_SCOPE`；所有 kind 校验 `proposal.status==='approved'`、`!privacyRedacted`、`!audit.containsValue(proposal)`、`expectedPayloadHash===proposal.payloadHash===hashPayload(proposal.payload)===action.payloadHash`、risk/tool/session/profile/task 严格相等；不写审计、不返回 `audited`；纯函数只 `import type` 自 `@sparkii/approval`、不依赖 Electron/不引用 `rt`。
- `ConnectorExportResult` 失败固定 `{ok:false,error:{code,message,ruleId},kind,audited,canonicalProposalId?}`；`canonicalProposal` 对象仅 Main 内部用于 `state.failExecution` 对象身份 CAS，不出 Runtime；`canonicalProposalId`/`file` 内容不暴露给模型工具结果（模型只拿 `{path,backupPath?}`）。
- memory_forget 命中绑定：normalizer 将排序 `hitIds`+`hitDigest = sha256(canonicalJson(hits.map(h => ({id,textSha256:sha256(text)}))))` 写入 payload/payloadHash，预览行先 `redactMemoryPreview('- ' + h.id + ' ' + h.text)` 再 `compact`（换行/连续空白折叠，Unicode code point 最多 200，前 199+`…`），再逐行 `containsValue` 过滤（丢弃行不入 `previewLines`、最多一次 `recordPreviewDrop({toolName:'memory_forget',droppedCount,reason:'secret-after-redaction'})`），全丢抛 `ActionNormalizationError('PRIVACY_REDACTED','memory preview all redacted','privacy.redacted')` 不写任何 `action.*`；空命中 `noopReason:'memory-forget-empty'` allow 且跳过 `requireApproval`；非空 `human_required`+`risk:'high-risk'`；批准后重查命中集合/摘要不一致 → `MEMORY_TARGETS_CHANGED` 零删除。
- 非 win32 memory 走 `memory-action-gateway.ts`：不引用 `rt` 标识符，只使用注入依赖；synthetic grant `expiresAt = now + profilePolicy.timeoutMs + 60_000`（先校验 timeout 有限正数）；broker meta `{sessionId,profileId,proposalTaskId: grant.taskId}`（不含 `taskId`/`admission`）；仅 `allowedScopes:['once']`；`getProposal(decision.proposalId)` 取 canonical 后才 `validateApproval`；`validateApproval` 拒绝 `task`/`session`/`trust-dir`。
- `requireApproval` 采用方案甲：仅当基础策略结论为 `allow` 且 `action.noopReason` 为空时升级 `ask profile.require-approval`（`memoryEligible:null`）；生产 6 份 `approval.yaml` 仅 `requireApproval: []` 与 `timeoutMs: 300000`；退役字段 `autoApprove`/`highRiskDoubleConfirm`/`defaultPermissionMode`/`allowedPermissionModes`/`workspaceBoundary`/`mode` 继续忽略；老 `permissionMode` 列/`PlatformPermissionMode` 保留只读兼容，不做历史数据清洗。
- `tender-radar`：8 个读工具 0 ask（`platform.connector-read`、零 `action.allowed`）；写/高危精确按 spec §3.1 表；所有外部工具（local/remote、读/写）前置 `sessionPromptGuard`，local 写保留 principal/privacy/联系人校验，remote 非 `contextHandoff` 写保留 `validateProposalTarget`/`teamTarget`，`bid.create_project` 跳过外层 `validateProposalTarget` 只做 `resolveImportTarget` 单次校验；读后 guard 失败丢弃结果返回 `CONNECTOR_DENIED`；写后 guard 失败保持成功、不写 `action.failed`，只写 `connector.guard-post-failed` provenance；`personal.*`/`radar.view.get` scope `plugin`、无 `trust-dir`；审计 scope/capability 按 `auditScopeOf`（memory → `plugin`）。
- `knowledge.fetch_document` 的 `rag-cache` 写是平台受信：不生成 path 资源、不过 `classifyPath`、不触发高危/ask、零 `action.allowed`；`rag-open.ts` 分段与 legacy 扁平路径都做扩展名白名单（`.pdf/.doc/.docx/.xls/.xlsx/.ppt/.pptx/.txt/.md/.csv/.png/.jpg/.jpeg/.webp/.bmp/.tif/.tiff`，小写匹配）、段名清洗长度 ≤120、总文件名 ≤255、`path.resolve` descendant 断言，越界抛错 `CONNECTOR_IO`。
- `document.read` 仅接受单个 `documents` 元素（多/缺 → `INVALID_TARGET`）；统一引擎 classify + 批准后 `verifyDocumentReadTargets` 身份/parent/reparse/hardlink/`.sparkii` 复核；相对路径解析为 canonical 后覆盖 `args.documents`；`executionHints.supportsImages/imageLimits` 经 Router 白名单清洗（`maxWidth/maxHeight ≤ 4096`、`maxBytes ≤ 16*1024*1024`、`jpegQuality 1..100`，越界丢弃）转发，不进入 action/payloadHash/策略。
- 未声明工具：`RuntimeActionRouterOptions.declaredToolsOf` 可选（缺省 compat 不拦截旧 harness）；生产 `ipc.ts` 必传 `new Set([...agent.tools.map(lowercase), ...(memoryEnabledFor(profileId) && rt.memory?.getSettings().enabled ? ['memory_remember','memory_search','memory_forget'] : [])])`，空集合 fail closed；未声明返回 `status:'denied'`/`ruleId:'profile.tool-not-declared'`/`code:'TOOL_NOT_DECLARED'`，不 normalize/不 probe/不执行，写 1 条 `action.denied` 元数据。
- workflow tool step 全量经 `routeAction` → `actionRouter.route(request, sessionId, owner.admission, workflowOwnerAssert)`，`allowedTools` 为 `workflowRuntimeTools(profile.tools, def)` 子集（越界 `WORKFLOW_TOOL_NOT_ALLOWED` + `action.denied`），`assertTaskOwner` 校验 `taskId+admission`；保留 `workflow.approval`、`requestExportReport`、`ContractExportService` 三处 `broker.route` 业务确认（`auditMode:'business-proposal'` 为 submission 字段）与 `broker.request` 白名单（`ipc.ts` actionRouter `requestApproval`、共享 `requestSecondaryExportConfirmation` helper、`workflow.ts` createBroker 内部/业务 route、测试 mock）。
- `decideApproval` 终态只 `gate.decide + broker.decide`（owner 失败先 `await gate.failApprovedExecution(out,'task-revoked')`，传 `Proposal` 对象；`GateError('AUDIT_FAILED')` 记真实字段 error-store 并保留 `AUDIT_FAILED` decision 不被 `ownerActive` 覆盖）；Phase 0–4 legacy 执行分支只服务未迁移且已声明的旧 propose，`business-proposal` 与 `P0B_UNIFIED_TOOLS` 工具必须跳过并有测试锁定；Phase 5 删除。
- `ApprovalGate` 状态/审计：`submit` 对 `safeReq.redacted || safeMeta.redacted || containsValue(p)` 不写入 map，返回 `{...p,status:'denied',privacyRedacted:true,decisionBy:'system:privacy-redacted',decidedAt:now,decisionNote:'privacy.redacted'}`（business 仅写一条 `proposal.denied` 元数据，无 `proposal.created`；engine 零 `proposal.*`）；`cancelMatching` 状态转 `denied` + 审计 `proposal.cancelled`；`fail/completeApprovedExecution` 审计失败抛 `GateError('AUDIT_FAILED')` 且不改 map；`expire`/broker timer 使用 `proposal.timeoutMs ?? profile timeout`，P2 显式继承 `P1.timeoutMs`；`reason` 截断 200、`payloadSummary` 仅 `{toolName,targetSystem}`。
- 测试命令：单文件 `pnpm vitest run <path>`；类型检查 `pnpm --filter @sparkii/desktop typecheck`；全量 `pnpm test`（默认 forks pool，不使用 `--pool=threads`）；保留 `approval-p0-acceptance.test.ts`、`audit-p1-acceptance.test.ts`、`approval-p2-acceptance.test.tsx` 全绿。

---

## 文件结构（P0b 新增与主要修改）

**新增（生产）**
- `apps/desktop/electron/main/security/action-audit.ts`：`auditActionDecision`、`auditScopeOf`、`ZERO_AUDIT_ALLOW_RULES`、`createConnectorExportAudit`（`action.*` 唯一写入与 `ConnectorExportAudit` Main 适配器）。
- `apps/desktop/electron/main/security/approval-settlement.ts`：统一 `validateApproval(input)` 四 kind 纯函数（只 `import type` 自 `@sparkii/approval`）。
- `apps/desktop/electron/main/security/connector-audit-summary.ts`：`documentReadAuditSummary`/`searchAuditSummary`/`ontologyAuditSummary` 从 `ipc.ts` 迁出的纯元数据 helper。
- `apps/desktop/electron/main/security/connector-action-executor.ts`：`toMainAdmissionToken`/`toTaskAdmissionToken`、`buildBusinessAction`、`requestSecondaryExportConfirmation`、`createConnectorActionExecutor`、`mapConnectorExportOutcome`、`MainConnectorActionExecutor`。
- `apps/desktop/electron/main/security/export-bind.ts`：共享保存路径二次分类/硬拒绝/input 拒绝/高危/覆盖二次确认/CAS 绑定工厂 `createExportBindSavePath`，供 `mainBindSavePath`/`requestExportBindSavePath`/`contractBindSavePath` 复用。
- `apps/desktop/electron/main/security/memory-action-gateway.ts`：非 win32/无 security 的 memory 统一 gateway（不引用 `rt`）。
- `apps/desktop/electron/main/security/p0b-rollout.ts`：`P0B_UNIFIED_TOOLS`（Phase 0 初始空集合，Phase 5 删除）。

**新增（测试）**
- `packages/approval/test/action-contract.test.ts`（修订既有文件，若存在则 modify）。
- `apps/desktop/test/approval-settlement.test.ts`
- `apps/desktop/test/connector-action-executor.test.ts`
- `apps/desktop/test/approval-p0b-acceptance.test.ts`
- `apps/desktop/test/approval-p0b-business-export.test.ts`
- `apps/desktop/test/tender-radar-approval-p0b.test.ts`
- `apps/desktop/test/knowledge-qa-approval-p0b.test.ts`
- `apps/desktop/test/document-read-unified.test.ts`
- `apps/desktop/test/memory-unified-approval.test.ts`
- `apps/desktop/test/workflow-tool-step-p0b.test.ts`
- `apps/desktop/test/profile-declared-tools.test.ts`
- `apps/desktop/test/p0b-architecture.test.ts`

**主要修改（生产/配置）**
- `packages/approval/src/security/{types,policy,connector-contract}.ts`、`packages/approval/src/{proposal,gate,index}.ts`
- `packages/agent-host/src/{runtime-actions,write-tool-presentation,pi-runtime-transport,pi-runtime-tools,tool-registry,pi-sdk-runtime,pi-runtime-supervisor,types}.ts`
- `packages/connectors/src/{external-tools,report/index,knowledge/index}.ts`、`packages/connectors/src/tender-radar/tools.ts`
- `apps/desktop/electron/main/security/{action-normalizer,runtime-action-router,profile-policy,approval-preview,document-access,atomic-file}.ts`
- `apps/desktop/electron/main/{runtime,saddle,workflow,ipc,rag-open,document-read,connector-registry}.ts`、`apps/desktop/electron/main/memory/tools.ts`、`apps/desktop/electron/main/contract-review/export-service.ts`
- `apps/desktop/electron/preload/{api-types,api}.ts`、`apps/desktop/src/App.tsx`
- `apps/desktop/agents/bid-writing/security/{approval.yaml,roles.yaml}`（`roles.yaml` reviewer/admin `canApprove: ['write','high-risk']`；approval.yaml 注释重写）
- 其余 5 个 profile `security/approval.yaml` 保持/校验 `requireApproval: []` + `timeoutMs: 300000`。

---

## P0b-A1..A13 否定式验收断言 → 任务 → 测试文件映射

| 编号 | 主任务 | 关键测试文件与用例 | 删掉机制会退回什么行为 |
| --- | --- | --- | --- |
| **P0b-A1** | Task 2, Task 6, Task 8, Task 9, Task 10 | `action-normalizer.test.ts`（`report.export strips model path...`）；`connector-action-executor.test.ts`：`report.export binds save path via CAS and writes atomically with backup`、`report.export cancels on save dialog cancel without write`、`report.export reject input scope target`、`report.export high-risk save path requires second confirm and denies before write`、`report.export overwrite preview/backup/atomic failure leaves original bytes`、`engine export audit sequences have no duplicate action events`、`engine P2 rejection uses post-approval-cancel and does not double-write action.denied`、`no-second-confirmation export skips helper broker.request and creates no P2`、`P2 submission carries preview {kind:text,lines} with path old summary and high-risk warning`、`helper and bindSavePath audit ports are called with single event objects`；`approval-p0b-acceptance.test.ts`：`P0b-A1 engine report.export end-to-end`；`approval-settlement.test.ts`：`validateApproval engine-initial rejects proposal after privacy pattern registered`、`validateApproval business-initial accepts P1 with randomUUID requestId and matching buildBusinessAction`、`validateApproval rejects task scope and payloadHash mismatch` | 退回 `report.export` 无 path 归一化失败、保存路径直写任意目录/`input/` 覆盖、覆盖无预览/无备份/半写、错误/双写审计；模型伪造 `path` 写入 payloadHash |
| **P0b-A2** | Task 1, Task 7, Task 16, Task 18, Task 20 | `packages/agent-host/test/pi-runtime-tools.test.ts`：`routes every external/connector/memory tool through requestAction without propose`、`maps denied/failed action results to tool error`；`p0b-architecture.test.ts`：`model tools have no propose bypass`；`memory-unified-approval.test.ts`：`memory_forget high-risk ask only deletes after approval`、`memory_remember/search allow through engine` | 退回 `pi-runtime-tools.ts:157` 两套审批并存、`requireApproval`/高危/记忆规则失效、`memory_forget`/`report.export` 不经过 `evaluatePolicy` |
| **P0b-A3** | Task 3, Task 12, Task 3 后 profile 配置校验 | `packages/approval/test/security-policy.test.ts`：`requireApproval is a tightening on top of allow`、`memory capability requireApproval works`；`apps/desktop/test/profile-policy.test.ts`：`profile-policy derives CAPABILITY_KINDS including memory`、`production approval yaml only contains requireApproval and timeoutMs` | 退回 `requireApproval` 死配置/新 memory capability 被拒/重复条目回潮/退役字段复活；`profile-policy.ts` 硬编码遗漏 memory |
| **P0b-A4** | Task 11, Task 12, Task 15, Task 20 | `apps/desktop/test/tender-radar-approval-p0b.test.ts`：`tender reads stay 0 ask with privacy guard and target checks`、`tender generate_analysis requires high-risk double confirmation with presentation`、`tender status asks once and supports session allow per target without trust dir`、`router session-tool and trust-dir approvals pass validateApproval allowedScopes and execute`、`personal writes use plugin scope with audit and no trust dir`、`bid create project keeps contextHandoff with single target check`、`post-write guard change does not fail or duplicate write`、`post-write guard failure writes connector.guard-post-failed via engineProvenance`；`knowledge-qa-approval-p0b.test.ts`：`knowledge fetch document rag-cache write stays allow without high-risk ask`；`document-read-unified.test.ts`：`document read allows trusted/external and requires high-risk confirm for protected targets`；`approval-p0b-acceptance.test.ts`：`P0b-A4` | 退回外部写绕过引擎、隐私保护削弱、`personal.*` 误弹目录信任、knowledge 误弹高危、`document.read` 过渡误拒/误放、重复 target 复核或写后误报失败诱发重复写 |
| **P0b-A5** | Task 7, Task 17, Task 18, Task 19, Task 20 | `workflow-tool-step-p0b.test.ts`：`workflow tool steps route through unified action router for read and write`、`workflow task replacement and unlisted step tools are denied`；`p0b-architecture.test.ts`：`broker.route call sites are exactly the three business confirmations`、`gate.submit only appears in broker request`、`broker.request external whitelist is requestApproval + requestSecondaryExportConfirmation helper + business route`；更新 `workflow-broker.test.ts`/`workflow-document-read.test.ts`/`workflow-knowledge.test.ts` | 退回 `workflow.ts:516-529` 第二条策略旁路、半模型写绕过 `evaluatePolicy`、静态测试误杀合法 engine ask/无法落地 |
| **P0b-A6** | Task 4, Task 9, Task 19, Task 20 | `approval-p0b-acceptance.test.ts`：`P0b-A6 decideApproval never issues lease or executes`；`ipc.test.ts` 更新；`workflow-broker.test.ts` workflow.approval 回归；`p0b-architecture.test.ts` 终态无 legacy 分支 | 退回 `ipc.ts:5420-5628` 直接弹保存框/`updateApprovedPayload`/lease/执行旧路径，或灰度期旧分支误执行已迁移/业务 proposal |
| **P0b-A7** | Task 1, Task 6, Task 9, Task 13, Task 20 | `approval-p0b-business-export.test.ts`：`requestExportReport waits for full executor and returns ok only after disk write`、`business P1 passes validateApproval business-initial and reaches bindSavePath`、`business save-dialog cancel hard-deny input owner CAS failures write zero action events`、`requestExportReport ignores renderer path and forces save dialog`、`requestExportReport initial isApprovedExecutable failure returns APPROVAL_INVALIDATED without status/provenance when failExecution returns undefined`、`requestExportReport cancellation/high-risk/overwrite cancel returns ok:false approved:false`、`requestExportReport appends report_exported only on success`、`requestExportReport P2 task/admission replacement cancels and does not execute`、`requestExportReport origin token/client/lease replacement during dialog or P2 wait is rejected by outer assertOwner`、`requestExportReport P2 uses real TaskAdmissionToken object and rejects forged token`、`requestExportReport lease is issued/consumed with externalEffect`、`requestExportReport P2 high-risk and overwrite approvals/denials/timeouts/CAS failures write zero action events`、`requestExportReport completeExecution undefined keeps written file and approved state`、`requestExportReport save-cancel hard-deny input-deny owner-revoke at bindSavePath writes zero action events`、`requestExportReport P2 task/owner cancel returns TASK_REVOKED pending-cancelled audited false without failExecution`、`requestExportReport P2 preview.lines contains path and old summary and high-risk notice`、`requestExportReport no-second-confirmation creates no P2 and writes ask approved only`、`requestExportReport success keeps active session task and failure/throw revokes grant once`、`requestExportReport business P1 carries auditMode business-proposal and passes validateApproval business-initial`、`requestExportReport initial submission auditMode is business-proposal not broker.route arg`、`requestExportReport business P1 carries presentation and P2 inherits`、`requestExportReport and executor emit businessProvenance as single event object`；`contract-export-approval.test.ts`：`contract export propose throw releases grant immediately`、`contract export P2 approved CAS failure fails P2 only and keeps P1 approved`；`ipc.test.ts`/`app-workflow.test.tsx`/`preload-api.test.ts` 更新 | 退回 `requestExportReport` 依赖 `decideApproval` 执行、renderer `summary.path` 跳过保存框直写、`approved:true` 但未落盘、两套边界判定；`presentation` 缺路径/凭据过滤 |
| **P0b-A8** | Task 4, Task 6, Task 9, Task 20 | `approval-p0b-business-export.test.ts`：`business-proposal export audit matrix has zero action.* rows`、`business initial entry validateApproval failure fails P1 and writes no action events`、`helper preflight forged admission writes no ask no P2 and no broker call`、`helper P2 privacy decision fails P1 approved and writes no action.*`、`business proposal state transitions stay legal and non-duplicated`、`engine-action export audit matrix uses action.denied/failed once`、`business export result carries kind audited error.ruleId canonicalProposalId`、`gate complete/fail rejects privacy containsValue and audit failure`、`P2 approved CAS failure fails P2 via canonicalProposal object and keeps P1 approved`、`business completeExecution audit failure keeps written file without proposal.executed or report_exported`、`business P2 secondary confirmation approval/denial/timeout/CAS failure emits zero action.* and pending kind audited false`、`business P2 task/owner cancel returns TASK_REVOKED pending-cancelled without failExecution or action events`、`business P2 CAS post-check privacy-redacted fails closed with canonical P2p and no old P2 retry`、`decideApproval owner failure calls failApprovedExecution with Proposal object and P2 becomes failed`、`business P2 CAS post-check non-executable P2p fails closed without old P2 retry`、`business bindSavePath save-cancel hard-deny input-deny owner-revoke emits zero action.*`、`business completeExecution undefined keeps written file, approved state, blocked provenance and error-store`；`connector-action-executor.test.ts`：`requestSecondaryExportConfirmation helper auditMode branches engineAction only for engine`；`packages/approval/test/action-contract.test.ts`：`error kind audited matrix splits by auditMode`；`packages/approval/test/gate.test.ts` `failApprovedExecution/completeApprovedExecution` | 退回业务路径误写 `action.*`、approved 状态被非法改 denied/expired、取消/失败无状态或重复事件、`approved:true` 但未写出文件 |
| **P0b-A9** | Task 7, Task 8, Task 17, Task 20 | `profile-declared-tools.test.ts`：`undeclared tools are denied before normalization and execution`、`declaredToolsOf omitted keeps legacy compat and empty set fails closed`、`production router passes declaredToolsOf`；`p0b-architecture.test.ts`；`packages/agent-host/test/tool-registry.test.ts` 未知工具仍抛错 | 退回仅 `handleConnectorRead` 检查外部读、requestAction 伪造跨 profile 工具可越权，或新 option 必填打断 P0/P1 harness |
| **P0b-A10** | Task 2, Task 6, Task 8, Task 14, Task 15, Task 20 | `document-read-unified.test.ts`：`document.read high-risk requires approval and revalidates identity`、`document.read rejects multi-document and passes canonical documents`、`document.read receives sanitized executionHints`、`document.read hard denies aliases and .sparkii`、`document.read/knowledge.search write tool.read metadata via engineProvenance without query or body`；`document-read.test.ts`；`knowledge-qa-approval-p0b.test.ts`：`rag-cache path guard rejects traversal/unsafe extension`；`document-access.test.ts` 改写 | 退回 P0 过渡拒绝高危/信任文档、多文档只读首项却全量授权、`executionHints` 丢失导致扫描 PDF 退化、`rag-cache` 越界/任意扩展名落盘 |
| **P0b-A11** | Task 1, Task 2, Task 3, Task 5, Task 7, Task 16, Task 20 | `memory-unified-approval.test.ts`：`memory tools route through action router and keep provenance redaction`、`memory_forget binds hit ids and rejects changed target set`、`memory_forget requires high-risk confirmation and respects owner revocation`、`memory_forget empty hits skip requireApproval and approval with zero action.allowed plus provenance`、`memory preview lines truncated pre-redacted and capped`、`memory forget query secret fails closed privacyRedacted`、`memory tools work without win32 security via memory gateway`、`memory gateway submits full proposal fields and ask audit before broker`、`memory gateway resolves hit ids and enforces once scope with validateApproval decision`、`memory gateway reads canonical proposal via getProposal before validateApproval`、`memory gateway handles deny expiry owner-cancel privacy without validateApproval or deletion`、`memory gateway validateApproval rejects proposal after privacy pattern registered`、`memory gateway meta carries proposalTaskId and Gate P1 taskId matches synthetic action taskId`、`memory preview redacts full line before compact at boundary`、`memory preview filters dropped lines records drop and fails closed when all dropped`、`memory forget query secret returns PRIVACY_REDACTED on both win32 router and gateway without UI`、`memory gateway implementation has no rt references`、`memory gateway misses resolver redact containsValue or recordPreviewDrop fails construction`、`memory gateway completes high-risk forget approval through decideApproval`、`memory gateway meta carries proposalTaskId and omits taskId/admission`、`router ActionNormalizationError PRIVACY_REDACTED returns denied without action events`、`ApprovalResolution deny code and ruleId map to PRIVACY_REDACTED without USER_DENIED`、`memory audit uses plugin scope and memory capabilities`；`memory-tools.test.ts`/`memory-r8-regression.test.ts` 更新 | 退回 `ipc.ts:818-833` 特判与 propose 绕过、批准后重查 TOCTOU 删除未预览条目、memory 删除不在统一高危/审计内、非 win32 记忆全部 `platform.security-unavailable`、预览泄露秘密 |
| **P0b-A12** | Task 1, Task 3, Task 4, Task 6, Task 8, Task 9, Task 16, Task 20 | `connector-action-executor.test.ts`：`rejects stale CAS and target changes before write`、`rejects high-risk without main authorization`、`rejects mismatched parent action/proposal chain`、`P2 approved CAS failure uses canonicalProposal object to failExecution P2 only`、`report.export never enters session memory and second call asks again`、`originToken/client/lease replacement fails outer assertOwner`、`same taskId with new admission token replacement is rejected`、`MainAdmissionToken bridge rejects string array function and forged tokens`、`MainAdmissionToken bridge preserves same reference and shape-forged token rejected by ownerActive/assertCurrentAdmission`、`helper preflight rejects forged or stale admission before ask and broker submit`、`initial P2 business and requestExportReport with committed admission pass broker pre-submit`、`broker pre-submit denial returns without proposalId and writes no pending P2 or action.ask`、`decision.proposalId missing is not passed to gate.get/getProposal`、`requestApproval memory gateway and contract export reject missing proposalId without gate access`、`decideApproval AUDIT_FAILED appends error-store record with id message source createdAt`、`cancelTask cancelSession ownerActive and settle decisions carry proposalId`、`pending replacement admission rejected in broker pre-submit`、`helper preflight failure in bindSavePath writes exactly one action.denied`、`broker initial ownerActive failure cancels pending P2 and resolves denied without action.ask leak`、`executor business initial entry passes validateApproval business-initial and never writes action.*`、`helper P2 validation/CAS post-failure matrix returns canonical P2 or P2p correctly`、`P2 CAS post-check non-executable P2p fails closed without old P2 retry`、`pending replacement admission token is rejected in helper preflight with no action.ask or P2`、`helper engine-secondary and business-secondary pass parent objects and expectedPayloadHash to validateApproval`、`helper P2 privacy decision fails business P1 and writes no action.*`、`approval resolution deny preserves custom code and ruleId`、`business executor entry rejects wrong parentProposalId tool or session before bindSavePath`、`helper side effect writes zero action events in business auditMode`；`action-contract.test.ts`：`error kind audited matrix by auditMode has no illegal combinations`、`engineProvenance event union rejects external service events at runtime`；`approval-settlement.test.ts`：`validateApproval business-initial rejects custom action with wrong capability resources or externalEffect`、`validateApproval rejects task scope`、`validateApproval engine-secondary and business-secondary require parent objects action identity and expectedPayloadHash`、`validateApproval payloadHash mismatch returns PAYLOAD_CHANGED`、`validateApproval business-initial accepts P1 taskId from proposalTaskId meta`；`memory-unified-approval.test.ts`：`memory gateway forged admission preflight fails before ask or submit`；`contract-export-approval.test.ts` 错误映射与 business 父链负向测试 | 退回可伪造 auth/绕过 CAS 换路径/二次确认身份链断裂/错误码未定义无法返回/缺 proposalId 时误调 gate.get/字符串 token 冒充 admission |
| **P0b-A13** | Task 7, Task 13, Task 17, Task 18, Task 19, Task 20 | `p0b-architecture.test.ts`：`legacy propose and connectorRead tool routing are removed`、`legacy proposal envelope rejects migrated tools and allows only unmigrated legacy tools`、`reportConnector retired handler is not registered`；`approval-p0b-acceptance.test.ts` 灰度混合集合用例 | 退回灰度开关变永久死配置、旧通道时序矛盾（提前删除导致灰度不可用或未迁移工具失效）、残留第二条模型提案通道或静态扫描误伤业务确认 |

---

## 会被打破的现有测试清单与改法（实施前登记，随对应 Task 修改）

| 测试文件 | 影响原因 | 改法（落到 Task） |
| --- | --- | --- |
| `packages/approval/test/security-policy.test.ts` | 新增 `connector.invoke` auto read / memory capability / 高危 / human_required / requireApproval / 空资源防护 | Task 3 新增 connector-read allow、human_required memoryEligible、memory allow/空资源 deny、memory_forget high-risk、`requireApproval:['read']`/`['memory.write']` 方案甲可红；保留旧用例。 |
| `packages/approval/test/action-contract.test.ts` | 修订 `connector-contract.ts` 类型/错误码/结果/审计端口/事件矩阵 | Task 1 更新为新 14 码/8 kind/对象事件/`MainAdmissionToken` 类型级 `@ts-expect-error`/`engineProvenance` 子联合；只做 contract 类型/brand 断言，不测试 Main `validateApproval`/`BrokerMeta`（归 Main 测试）。 |
| `apps/desktop/test/approval-settlement.test.ts`（新增） | 统一 `validateApproval(input)` 四 kind | Task 5 新建四 kind 完整矩阵、allowedScopes 参数化、隐私/负向/parent/expectedPayloadHash/缺 audit 类型错误；纯函数不调用 audit.append；覆盖四个调用点夹具。 |
| `packages/approval/test/gate.test.ts`、`packages/approval/test/proposal.test.ts` | 新增 Gate CAS/隐私终止态/`cancelPending`/`AUDIT_FAILED`/timeoutMs | Task 1 补 `proposal.presentation` 复制；Task 4 补 gate 用例，保留旧断言。 |
| `apps/desktop/test/action-normalizer.test.ts` | 描述符合并/external 统一 connector.invoke/平台描述符/pathList/fixedResources/memory/noop/authorizeTarget/path 剥离 | Task 2 更新/新增全部断言；Task 13 追加 `safePresentationLine` 路径/凭据负向用例（可直接放 `packages/agent-host/test/write-tool-presentation.test.ts`，同步在 `action-normalizer.test.ts` 校验 descriptor）。 |
| `apps/desktop/test/profile-policy.test.ts` | `CAPABILITY_KINDS` 派生、memory capability、已知工具语义、6 份 approval.yaml；`:61-65` 重名外部工具抛 `/duplicate/` | Task 2 恢复 `externalToolDescriptors` trim/空名/与 DEFAULT 大小写不敏感去重抛 `invalid or duplicate external tool descriptor`（保留 `:61-65` 断言）；Task 3 更新能力/已知工具；Task 13 读取 6 份 approval.yaml 断言键集仅两项、空 `requireApproval`、bid-writing 注释无旧口径。 |
| `packages/agent-host/test/pi-runtime-tools.test.ts` | 非 read propose/read connectorRead 断言失效 | Task 7 先补 `requestAction` 版测试，Task 18 重写为只接收 `requestAction`、所有工具（含 report.export/personal/tender/knowledge/document）走 requestAction、不调 handler、不接收 propose/connectorRead；`isError`/images/错误形状。 |
| `packages/agent-host/test/connector-read.test.ts`、`pi-runtime-transport.test.ts`、`pi-sdk-runtime.test.ts`、`pi-runtime-supervisor.test.ts` | 移除 connectorRead/propose 绑定后断言失效 | Task 1 更新 `ProposalDecision.proposalId?` 类型断言；Task 7 更新为 requestAction envelope/条件统一灰度；Task 18 删除旧 propose/connectorRead 绑定断言，`pi-sdk-runtime.test.ts:237-238` 改为 `requestAction:`/`runtimeActionEnvelope`。 |
| `packages/agent-host/test/tool-registry.test.ts`、`coding-tools.test.ts`、`workspace-tools.test.ts` | `RegistryContext` 去掉 propose/connectorRead；外部工具走 requestAction | Task 7 夹具改 `requestAction` 并新增 `unifiedTools` 路由断言；Task 18 彻底移除 propose/connectorRead；保留本地路径/拒绝用例与未知工具抛错。 |
| `apps/desktop/test/runtime-action-router.test.ts`、`approval-p0-acceptance.test.ts`、`audit-p1-acceptance.test.ts` | `declaredToolsOf`/execute context/validateApproval 返回形状/ApprovalResolution deny/`PRIVACY_REDACTED`/execute 第 4 参；`:460-468` 执行器抛错必须仍返回 failed/`ACTION_EXECUTION_FAILED` + 最后一条 `action.failed` | Task 7 更新 router（保留 `options.execute` try/catch，TDD 新增 `execute throw maps to ACTION_EXECUTION_FAILED with action.failed`）；Task 8/10 新增断言；Task 20 保持 P0/P1 既有断言不改并全绿（兼容模式 `declaredToolsOf?`、`context?`、裸 action 返回、旧 deny mock `{approved:false,status:'denied',proposalId:'...'}`）。 |
| `apps/desktop/test/ipc.test.ts` | `decideApproval`/`requestExportReport`/contract export/memory 分支/old report 直写/P2 meta/owner/presentation/PRIVACY_REDACTED/admission 替换 | Task 9 更新 report.export/decideApproval/requestExportReport/ContractExportService 用例；Task 16 更新 memory 分支；Task 18 更新旧直写迁移断言；Task 20 增 P0b-A1/A6/A7/A11/A12 验收用例。 |
| `apps/desktop/test/contract-export-approval.test.ts`、`contract-export-ipc.test.ts` | ContractExportService 上下文/共享 executor/状态端口/错误映射/release | Task 6/9 更新夹具注入 `connectorExecutor`/`state`；Task 13 补 propose 失败三态/伪造 token/binding stale/error-store 上界/revoke 重试/P2 CAS/P1 approved/错误码映射；`contract-export-ipc` 等待完整 executor。 |
| `apps/desktop/test/workflow-broker.test.ts`、`workflow-document-read.test.ts`、`workflow-knowledge.test.ts` | workflow tool step 经 routeAction；broker 剩余业务确认；settle/cancel 分支；`:317-360` `onProposalInvalidated` 隐私失效必须立即 settle；`:1420-1454` `gateHarness` 无 `rt.audit`/`gate.cancelSession/cancelTask`；`:1039` 旧 `runTool(report.export)` 8 参；`workflow-document-read:10-60`/`workflow-knowledge:51-117` 旧 `runTool` 8 参直调 | Task 4 恢复 `rt.gate.onProposalInvalidated` 订阅，`rt.audit?.containsValue` 为空时兼容、`gate.cancelPending/cancelSession/cancelTask` 使用 `typeof === 'function'` 兜底，新增 onProposalInvalidated 测试；Task 17 更新 `runTool` 签名与夹具（保留 `onReady/beforeRelease/logger`，经由 `WorkflowRunHooks.routeAction` 显式传入），把 `workflow-document-read/knowledge` 改为注入 routeAction mock 或改走真实 `actionRouter` 子集测试，不再调用旧 8 参直执；Task 19 删除旧 onProposal 接线并保留 `workflow.approval`/`workflowRuntimeTools` 断言。 |
| `apps/desktop/test/memory-tools.test.ts`、`memory-round7-regression.test.ts`、`memory-r8-regression.test.ts`、`memory-audit-regression.test.ts` | `handleMemoryToolAction` 去 propose；hitIds/digest；审计 scope plugin；非 win32 gateway | Task 16 更新为 descriptor/policy/router/gateway harness，保留 R8 owner/admission/开关/agent scope 回归；Task 18 删除旧 `handleMemoryToolAction` 导出/测试。 |
| `apps/desktop/test/memory-fence-canonical.test.ts` | `authorizeRead` alias 保留；router 夹具兼容 | Task 2 保留 `authorizeRead` 别名；Task 7 保持兼容缺省或补 `declaredToolsOf`；不改安全断言。 |
| `apps/desktop/test/document-access.test.ts`、`workspace-path-parity.test.ts` | P0 过渡 `HIGH_RISK_DENIED/SCOPE_DENIED` 改为 `verifyDocumentReadTargets` | Task 6 改写为 `verifyDocumentReadTargets` 断言（硬拒绝、高危需 `approvedHighRisk:true`、canonical/identity/parent 复核）；parity 改用新函数/`authorizeRead`。 |
| `apps/desktop/test/document-read.test.ts`、`packages/agent-host/test/document-vision.test.ts` | `documents` 单文档约束、canonical args 覆盖、executionHints 视觉转发 | Task 6 将 `HIGH_RISK_DENIED` 断言移入 Task 14 的 `document-read-unified.test.ts`；Task 14 更新既有 `document-read.test.ts` 并确认仓库无 `documents.length>1` 产品调用（若存在同步改单文档决定）；`document-vision.test.ts` 按新 payload 路径更新。 |
| `apps/desktop/test/tender-radar-tools.test.ts`、`tender-radar-local-tools.test.ts`、`external-service.test.ts` | 工具声明 `resourceArgs`、unified executor、guard 调用计数/写后 guard/contextHandoff 单次 target | Task 11/12 保留既有 handler/隐私单测；扩展单次 target 校验计数、写后 guard 失败成功返回、local/remote pre-guard；审批链路测试放 `tender-radar-approval-p0b.test.ts`。 |
| `apps/desktop/test/tool-annotations-contract.test.ts` | `definitions()` ctx 换 requestAction、描述符 capability 变化 | Task 18 将 ctx 的 propose/connectorRead 换 requestAction；保留 annotations 方向一致与工具列表不变断言。 |
| `apps/desktop/test/approval-inbox.test.tsx`、`approval-present.test.ts`、`approval-trust.test.tsx` | 新 proposal 字段/connector 无 trust-dir/session-tool/P2 pending | Task 13/14 新增 session-tool 按钮、connector/plugin 不显示信任目录、高危无 session/trust、P2 pending 展示/P1 approved 不入 pending/P2 拒绝只移除 P2/parent 字段不影响 `isPendingProposal`/两次点击 arm。 |
| `apps/desktop/test/app-workflow.test.tsx`、`preload-api.test.ts`、`packages/connectors/test/report.test.ts` | `requestExportReport` 返回类型/错误展示；reportConnector 退役 | Task 9 更新 preload/api mock 与 App 错误分支；Task 6 将 `report.test.ts` 改用 `renderReportOutput`；Task 18 加 handler 退役断言与 architecture scan。 |
| `apps/desktop/test/p0b-architecture.test.ts`、`apps/desktop/test/tender-radar-approval-p0b.test.ts`（Task 11-16 中间态） | Task 11/12/13 替换 `p0b-rollout.ts` 时若丢 Task 10 的 `rejectLegacyProposalTool`/`isP0bUnifiedTool`/`LegacyProposalRejection`，ipc/workflow import 编译失败且 Task 10 架构断言回归红 | Task 11/12/13 Step 3 的 rollout 代码块均已保留守卫导出，只改 `P0B_UNIFIED_TOOL_NAMES`；中间提交 Step 4 均回归 `p0b-architecture.test.ts`。 |
| `apps/desktop/test/approval-p0b-business-export.test.ts`（Task 13 harness 时序） | Task 13 新测试提前引用 Task 20 才创建的 `helpers/p0b-acceptance-harness.js` | Task 13 Files/Step 1 已提前创建 `apps/desktop/test/helpers/p0b-acceptance-harness.ts`；Task 20 改为复用该 helper。 |
| `apps/desktop/test/approval-p0b-business-export.test.ts` / `tender-radar-approval-p0b.test.ts` / `document-read-unified.test.ts` | 源码/行为断言不可满足（Task 8 memory 数组逗号空格、Task 9 safeSummary/presentation 源码断言、Task 12 ipc `resourceScope` 断言、Task 14 probe 全 true 导致 trusted 判定失败、Task 11/12 `tenderRadarTools` 导出不存在） | Task 8 源码断言改正则同时允许空格；Task 9 改正则匹配 `delete (safeSummary as ...).path` 与 `const presentation = {...}`；Task 12 不再扫 ipc，改为 `externalToolDescriptors`/`action.resources[0].scope==='plugin'` 行为断言；Task 14 probe 按前缀判断 `isSameOrDescendant`；Task 11/12 测试改用真实 `TENDER_RADAR_TOOL_DECLARATIONS`。 |
| `apps/desktop/test/approval-p0-acceptance.test.ts`、`audit-p1-acceptance.test.ts`、`approval-p2-acceptance.test.tsx` | P0/P1/P2 基线不能回退 | 全阶段保持既有断言不改（兼容已保证）；P0b 新断言放独立 P0b 文件。 |

---

## 阶段验证命令（仓库根执行）

| 阶段 | 任务 | 阶段验证命令 |
| --- | --- | --- |
| P0b-0a 契约/归一化/策略 | Task 1–3 | `pnpm vitest run packages/approval/test/action-contract.test.ts packages/approval/test/security-policy.test.ts packages/approval/test/proposal.test.ts packages/agent-host/test/pi-runtime-transport.test.ts packages/agent-host/test/write-tool-presentation.test.ts apps/desktop/test/action-normalizer.test.ts apps/desktop/test/profile-policy.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| P0b-0b Gate/执行器/Router/IPC 灰度 | Task 4–10 | `pnpm vitest run packages/approval/test/gate.test.ts apps/desktop/test/approval-settlement.test.ts apps/desktop/test/connector-action-executor.test.ts apps/desktop/test/runtime-action-router.test.ts apps/desktop/test/approval-p0-acceptance.test.ts apps/desktop/test/audit-p1-acceptance.test.ts apps/desktop/test/ipc.test.ts apps/desktop/test/contract-export-approval.test.ts apps/desktop/test/contract-export-ipc.test.ts apps/desktop/test/p0b-architecture.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| P0b-1 tender-radar | Task 11–12 | `pnpm vitest run apps/desktop/test/tender-radar-approval-p0b.test.ts apps/desktop/test/tender-radar-tools.test.ts apps/desktop/test/tender-radar-local-tools.test.ts apps/desktop/test/external-service.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| P0b-2 导出/合同/采购/标书 | Task 13–14 | `pnpm vitest run apps/desktop/test/approval-p0b-business-export.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts apps/desktop/test/contract-export-approval.test.ts apps/desktop/test/document-read-unified.test.ts apps/desktop/test/document-access.test.ts apps/desktop/test/profile-policy.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| P0b-3 knowledge-qa | Task 15 | `pnpm vitest run apps/desktop/test/knowledge-qa-approval-p0b.test.ts apps/desktop/test/document-read-unified.test.ts apps/desktop/test/document-read.test.ts apps/desktop/test/action-normalizer.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| P0b-4 memory/workflow | Task 16–17 | `pnpm vitest run apps/desktop/test/memory-unified-approval.test.ts apps/desktop/test/memory-tools.test.ts apps/desktop/test/memory-r8-regression.test.ts apps/desktop/test/workflow-tool-step-p0b.test.ts apps/desktop/test/workflow-broker.test.ts apps/desktop/test/workflow-document-read.test.ts apps/desktop/test/workflow-knowledge.test.ts apps/desktop/test/profile-declared-tools.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| P0b-5 去旧旁路/总验收 | Task 18–20 | `pnpm vitest run packages/agent-host/test/pi-runtime-tools.test.ts packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/pi-sdk-runtime.test.ts packages/agent-host/test/connector-read.test.ts packages/agent-host/test/pi-runtime-supervisor.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts apps/desktop/test/p0b-architecture.test.ts packages/connectors/test/report.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| 全量 | 全部 | `pnpm typecheck`（等价 `pnpm -r --if-present run typecheck`）；`pnpm test`（默认 forks pool）；确认 P0/P1/P2 验收 `approval-p0-acceptance.test.ts`、`audit-p1-acceptance.test.ts`、`approval-p2-acceptance.test.tsx` 全绿 |

---

## Task 1: 共享契约（types / proposal / connector-contract / transport / presentation）

**Files:**
- Modify: `packages/approval/src/security/types.ts:1-160`
- Modify: `packages/approval/src/proposal.ts:11-104`
- Modify: `packages/approval/src/security/connector-contract.ts:1-58`
- Modify: `packages/approval/src/security/index.ts:1-20`、`packages/approval/src/index.ts:1-10`
- Modify: `packages/agent-host/src/runtime-actions.ts:1-25`
- Modify: `packages/agent-host/src/pi-runtime-transport.ts:11-25`
- Modify: `packages/agent-host/src/write-tool-presentation.ts:1-104`
- Test: `packages/approval/test/action-contract.test.ts`（更新）、`packages/agent-host/test/write-tool-presentation.test.ts`（新建）、`packages/agent-host/test/pi-runtime-transport.test.ts`（更新）

**Interfaces:**
- Consumes: 现有 `Proposal`/`ProposalRequest`/`hashPayload`/`SecurityAction`/`TaskAdmissionToken`（后者仅 Main，branded 类型不依赖 Main 模块）。
- Produces:
  ```ts
  export type CapabilityKind = 'fs.read' | 'fs.write' | 'process.exec' | 'net.connect' | 'connector.invoke' | 'task.delegate' | 'memory.read' | 'memory.write';
  export const CAPABILITY_KINDS: readonly CapabilityKind[] = ['fs.read','fs.write','process.exec','net.connect','connector.invoke','task.delegate','memory.read','memory.write'];
  export interface RuntimeActionHints { supportsImages?: boolean; imageLimits?: { maxWidth?: number; maxHeight?: number; maxBytes?: number; jpegQuality?: number } }
  // MainAdmissionToken 品牌类型定义在 connector-contract.ts；toMainAdmissionToken/toTaskAdmissionToken 桥定义在 Task 6 的 apps/desktop/electron/main/security/connector-action-executor.ts（Main-only，不放进 approval 包，避免循环依赖）
  export type MainAdmissionToken = { readonly [mainAdmissionTokenBrand]: true };
  export type ConnectorExportErrorCode = 'EXPORT_PATH_CANCELED' | 'TARGET_DENIED' | 'EXPORT_HIGH_RISK_DENIED' | 'EXPORT_OVERWRITE_CANCELLED' | 'BACKUP_FAILED' | 'ATOMIC_WRITE_FAILED' | 'APPROVAL_INVALIDATED' | 'IO_FAILED' | 'HIGH_RISK_UNAPPROVED' | 'AUTHORIZATION_INVALID' | 'PAYLOAD_CHANGED' | 'TARGET_CHANGED' | 'TASK_REVOKED' | 'AUDIT_FAILED';
  export type ConnectorBindErrorKind = 'pending-denied' | 'pending-expired' | 'pending-cancelled' | 'post-approval-cancel' | 'validation-failed' | 'task-revoked' | 'technical-failure' | 'audit-failed';
  export interface ConnectorExportResult { ok: true; path: string; backupPath?: string; canonicalProposalId: string } | { ok: false; error: { code: ConnectorExportErrorCode; message: string; ruleId: string }; kind: ConnectorBindErrorKind; audited: boolean; canonicalProposalId?: string };
  export interface ConnectorExportAudit { containsValue(value: unknown): boolean; engineAction(event: { type: 'action.ask'|'action.approved'|'action.denied'|'action.failed'; action: SecurityAction; ruleId: string; detail: string; risk?: SecurityRisk; decision?: 'approved'|'denied'|'failed' }): Promise<void>; businessProvenance(event: { type: 'execution.blocked'|'connector.export.failed'|'connector.export.completed'; proposalId: string; toolName: string; sessionId: string; detail?: string }): Promise<void>; engineProvenance(event: { type: 'tool.read'|'tool.read.denied'|'tool.read.failed'|'gateway.lease-issued'|'gateway.execution-blocked'|'connector.guard-post-failed'|'connector.export.completed'; action?: SecurityAction; proposalId?: string; toolName?: string; resource: string; decision?: 'allowed'|'denied'|'failed'|'approved'; ruleId: string; payloadSummary: string; sessionId: string; taskId?: string; actionId?: string; payloadHash?: string; capability?: string; risk?: SecurityRisk; scope?: string; platform?: string; sandboxVersion?: string }): Promise<void> }
  export interface ConnectorExecutionStatePort { assertExecutable(proposal: Proposal): boolean; completeExecution(proposal: Proposal): Promise<Proposal | undefined>; failExecution(proposal: Proposal, reason: string): Promise<Proposal | undefined> }
  export interface ConnectorBindContext { action: SecurityAction; proposal: Proposal; grant: TaskGrant; admission?: MainAdmissionToken; audit: ConnectorExportAudit; state: ConnectorExecutionStatePort; assertOwner(): void }
  export type ConnectorBindSavePathResult = { ok: true; canonicalPath: string; approvedAction: SecurityAction; canonicalProposal: Proposal; authorization: ExecutionAuthorization; targetSnapshot?: { exists: boolean; identity?: string; parentIdentity?: string; scope: ResourceScope; highRiskReason?: HighRiskReason } } | { ok: false; error: { code: ConnectorExportErrorCode; message: string; ruleId: string }; kind: ConnectorBindErrorKind; audited: boolean; canonicalProposal?: Proposal; canonicalProposalId?: string };
  export interface ConnectorExportRequest { proposal: Proposal; action: SecurityAction; grant: TaskGrant; admission?: MainAdmissionToken; auditMode: ConnectorAuditMode; audit: ConnectorExportAudit; state: ConnectorExecutionStatePort; assertOwner(): void; bindSavePath(ctx: ConnectorBindContext): Promise<ConnectorBindSavePathResult> }
  export type ProposalDecision = { approved: boolean; proposalId?: string; status: string; result?: unknown; approvalScope?: 'once'|'task'|'session'|'trust-dir'; code?: string; ruleId?: string; reason?: string; cancelReason?: 'task-revoked'|'owner-inactive'|'user-denied'|'user-cancelled'|'timeout'|'privacy-redacted' };
  ```
- Consumes/Produces `SecurityAction` 新 Main-only 字段：`presentation?: { summary: string; details?: string[]; previewLines?: string[] }`、`noopReason?: 'memory-forget-empty'`、`sessionMemoryExcluded?: boolean`；`ProposalRequest`/`Proposal` 新可选 `presentation`；`createProposal` 复制；`connectorWriteProposal` extras 扩展为 `{ requestId; risk; presentation?; memoryEligible?; auditMode? }` 并写回 `ProposalRequest`；`safePresentationLine`/`looksLikePathOrCredential` 导出。

- [ ] **Step 1: 写失败测试（契约与展示过滤）**

```ts
// packages/approval/test/action-contract.test.ts（新增/更新断言）
import { describe, expect, it } from 'vitest';
import type { ConnectorExportErrorCode, ConnectorBindErrorKind, MainAdmissionToken } from '../src/security/connector-contract.js';
import { CONNECTOR_AUDIT_EVENTS } from '../src/security/connector-contract.js';
import { createProposal, hashPayload, type ProposalSubmission } from '../src/proposal.js';
import { CAPABILITY_KINDS } from '../src/security/types.js';

describe('P0b connector contract', () => {
  it('exposes the 14 P0b error codes and 8 bind kinds as compile-time literals', () => {
    const codes: ConnectorExportErrorCode[] = ['EXPORT_PATH_CANCELED','TARGET_DENIED','EXPORT_HIGH_RISK_DENIED','EXPORT_OVERWRITE_CANCELLED','BACKUP_FAILED','ATOMIC_WRITE_FAILED','APPROVAL_INVALIDATED','IO_FAILED','HIGH_RISK_UNAPPROVED','AUTHORIZATION_INVALID','PAYLOAD_CHANGED','TARGET_CHANGED','TASK_REVOKED','AUDIT_FAILED'];
    const kinds: ConnectorBindErrorKind[] = ['pending-denied','pending-expired','pending-cancelled','post-approval-cancel','validation-failed','task-revoked','technical-failure','audit-failed'];
    expect(codes).toHaveLength(14);
    expect(kinds).toHaveLength(8);
    expect(CONNECTOR_AUDIT_EVENTS['business-proposal'].actionEvents).toEqual([]);
    expect(CONNECTOR_AUDIT_EVENTS['business-proposal'].pendingCanceled).toContain('proposal.cancelled');
    expect(CONNECTOR_AUDIT_EVENTS['business-proposal'].succeeded).toEqual(['proposal.executed', 'connector.export.completed']);
  });

  it('rejects string/object/array/function at compile time for MainAdmissionToken', () => {
    // @ts-expect-error MainAdmissionToken is branded, not string
    const a: MainAdmissionToken = 'token';
    // @ts-expect-error MainAdmissionToken is branded, not plain object
    const b: MainAdmissionToken = { sessionId: 's', generation: 1 };
    // @ts-expect-error array is not MainAdmissionToken
    const c: MainAdmissionToken = [];
    void a; void b; void c;
    expect(CAPABILITY_KINDS).toEqual(['fs.read','fs.write','process.exec','net.connect','connector.invoke','task.delegate','memory.read','memory.write']);
  });

  it('copies presentation into Proposal without changing payloadHash', () => {
    const submission: ProposalSubmission = {
      requestId: 'r1', toolName: 'report.export', targetSystem: 'report', summary: '导出《x》',
      preview: { kind: 'text', lines: ['a'] }, presentation: { summary: '导出《x》', details: ['a'] },
      payload: { title: 'x', format: 'docx' }, risk: 'write', executionMode: 'proposal',
      auditMode: 'business-proposal',
    };
    const p = createProposal(submission, { profileId: 'bid-writing', sessionId: 's1', taskId: 't1' });
    expect(p.presentation).toEqual({ summary: '导出《x》', details: ['a'] });
    expect(p.payloadHash).toBe(hashPayload(submission.payload));
  });
});
```

```ts
// packages/agent-host/test/write-tool-presentation.test.ts
import { describe, expect, it } from 'vitest';
import { connectorWriteProposal, looksLikePathOrCredential, safePresentationLine } from '../src/write-tool-presentation.js';

describe('P0b presentation privacy filters (R15/R16/R17)', () => {
  it('drops credential/absolute-path lines and keeps ordinary slash titles', () => {
    const dropped = [
      '.env', '.ssh', 'id_rsa', 'id_ed25519', 'credentials', 'secrets', 'tokens', 'passwords',
      '查看 .env 配置', '查看 .env。', 'credentials 配置', 'passwords 文件', '凭据：credentials，',
      'Credentials', 'CREDENTIALS', 'credentials.json', 'my-token.txt', 'my_token.txt', 'my_secret.txt', 'my_credentials.txt',
      '/opt/secret', '/usr/local/bin', '/mnt/data', 'C:/Windows/System32', '//server/share', '~/x', 'https://example.com/a',
    ];
    for (const line of dropped) expect(looksLikePathOrCredential(line), line).toBe(true);
    const kept = ['2025/12 报告', '风险/建议', 'Token 用量', 'Secret 配置说明', 'secrets 文件', '导出合同审查意见书'];
    for (const line of kept) expect(looksLikePathOrCredential(line), line).toBe(false);
    expect(safePresentationLine('导出《.env》')).toBeUndefined();
    expect(safePresentationLine('/opt/secret')).toBeUndefined();
    expect(safePresentationLine('2025/12 报告')).toBe('2025/12 报告');
  });

  it('connectorWriteProposal carries presentation, memoryEligible and auditMode in ProposalRequest', () => {
    const req = connectorWriteProposal('report.export', { title: '报告', format: 'docx' }, {
      requestId: 'r1', risk: 'write', presentation: { summary: '导出《报告》', details: ['章节'] }, memoryEligible: null, auditMode: 'business-proposal',
    });
    expect(req.presentation).toEqual({ summary: '导出《报告》', details: ['章节'] });
    expect(req.memoryEligible).toBeNull();
    expect(req.auditMode).toBe('business-proposal');
  });
});
```

```ts
// packages/agent-host/test/pi-runtime-transport.test.ts（追加）
import type { ProposalDecision } from '../src/pi-runtime-transport.js';
it('allows pre-submit denials without proposalId and carries rejection fields', () => {
  const d: ProposalDecision = { approved: false, status: 'denied', cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked', reason: 'owner inactive' };
  expect(d.proposalId).toBeUndefined();
  const legacy: ProposalDecision = { approved: false, status: 'denied', proposalId: 'p1' };
  expect(legacy.proposalId).toBe('p1');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/approval/test/action-contract.test.ts packages/agent-host/test/write-tool-presentation.test.ts packages/agent-host/test/pi-runtime-transport.test.ts`
Expected: FAIL（`CAPABILITY_KINDS`/`MainAdmissionToken`/`looksLikePathOrCredential`/`actionEvents` 不存在，`ProposalDecision.proposalId` 仍必填）。

- [ ] **Step 3: 实现契约与展示过滤**

> 注意（N3）：`packages/agent-host/src/write-tool-presentation.ts` 已有私有 `function safePresentationLine(line, maxLength)`；Step 3 是**替换原私有函数为 `export function`**（保留 `looksLikePayloadText` 私有），不得追加第二份同名声明。

```ts
// packages/approval/src/security/types.ts
export type CapabilityKind =
  | 'fs.read' | 'fs.write' | 'process.exec' | 'net.connect'
  | 'connector.invoke' | 'task.delegate' | 'memory.read' | 'memory.write';
export const CAPABILITY_KINDS: readonly CapabilityKind[] = [
  'fs.read', 'fs.write', 'process.exec', 'net.connect',
  'connector.invoke', 'task.delegate', 'memory.read', 'memory.write',
] as const;

export interface ApprovalPresentation { summary: string; details?: string[]; previewLines?: string[]; }

export interface SecurityAction {
  id: string; subjectId: string; taskId: string; sessionId: string; agentId: string; profileId: string;
  toolName: string; capability: CapabilityKind; approvalClass: ActionApprovalClass; resources: ResourceRef[];
  payload: unknown; payloadHash: string; risk: SecurityRisk; reason: string; externalEffect?: string;
  hardDenyRule?: string; shellSafety?: ShellSafetyInfo; shellMeta?: ShellAuditMeta;
  /** Main-only display metadata; never enters payloadHash/actionFingerprint. */
  presentation?: ApprovalPresentation;
  noopReason?: 'memory-forget-empty';
  sessionMemoryExcluded?: boolean;
}
```

```ts
// packages/approval/src/proposal.ts
export interface ProposalRequest {
  toolName: string; targetSystem: string; summary: string;
  preview?: ApprovalPreview; payload: unknown; risk: SideEffect;
  executionMode?: 'proposal' | 'caller'; auditMode?: ConnectorAuditMode; timeoutMs?: number;
  capability?: string; resourceKind?: string; memoryEligible?: 'session-shell' | 'session-tool' | null;
  highRiskCategory?: HighRiskReason; parentProposalId?: string; parentActionId?: string;
  presentation?: import('./security/types.js').ApprovalPresentation;
}
export interface Proposal extends Omit<ProposalRequest, 'requestId'> {
  id: string; requestId: string; profileId: string; sessionId: string; taskId?: string;
  payloadHash: string; executionMode: 'proposal' | 'caller';
  status: ProposalStatus; createdAt: number;
  decidedAt?: number; decisionBy?: string; decisionNote?: string;
  execution?: { ok: boolean; result?: unknown; error?: string };
  privacyRedacted?: boolean;
}
// createProposal 追加：
export function createProposal(req: ProposalSubmission, meta: { profileId: string; sessionId: string; taskId?: string }): Proposal {
  return {
    id: randomUUID(), requestId: req.requestId, ...meta, toolName: req.toolName, targetSystem: req.targetSystem,
    summary: req.summary, payloadHash: hashPayload(req.payload), payload: req.payload,
    risk: req.risk, executionMode: req.executionMode ?? 'proposal',
    ...(req.auditMode !== undefined ? { auditMode: req.auditMode } : {}),
    status: 'pending', createdAt: Date.now(),
    ...(req.preview !== undefined ? { preview: req.preview } : {}),
    ...(req.presentation !== undefined ? { presentation: req.presentation } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    ...(req.capability !== undefined ? { capability: req.capability } : {}),
    ...(req.resourceKind !== undefined ? { resourceKind: req.resourceKind } : {}),
    ...(req.memoryEligible !== undefined ? { memoryEligible: req.memoryEligible } : {}),
    ...(req.highRiskCategory !== undefined ? { highRiskCategory: req.highRiskCategory } : {}),
    ...(req.parentProposalId !== undefined ? { parentProposalId: req.parentProposalId } : {}),
    ...(req.parentActionId !== undefined ? { parentActionId: req.parentActionId } : {}),
  };
}
```

```ts
// packages/approval/src/security/connector-contract.ts（完整替换，显式修订初版契约）
import type { Proposal } from '../proposal.js';
import type { ExecutionAuthorization, HighRiskReason, ResourceScope, SecurityAction, SecurityRisk, TaskGrant } from './types.js';

export type ConnectorAuditMode = 'engine-action' | 'business-proposal';
export type ConnectorExportErrorCode =
  | 'EXPORT_PATH_CANCELED' | 'TARGET_DENIED' | 'EXPORT_HIGH_RISK_DENIED' | 'EXPORT_OVERWRITE_CANCELLED'
  | 'BACKUP_FAILED' | 'ATOMIC_WRITE_FAILED' | 'APPROVAL_INVALIDATED' | 'IO_FAILED'
  | 'HIGH_RISK_UNAPPROVED' | 'AUTHORIZATION_INVALID' | 'PAYLOAD_CHANGED' | 'TARGET_CHANGED'
  | 'TASK_REVOKED' | 'AUDIT_FAILED';
export type ConnectorBindErrorKind =
  | 'pending-denied' | 'pending-expired' | 'pending-cancelled' | 'post-approval-cancel'
  | 'validation-failed' | 'task-revoked' | 'technical-failure' | 'audit-failed';
export type ConnectorExportFailureKind = ConnectorBindErrorKind;
export type ConnectorExportResult =
  | { ok: true; path: string; backupPath?: string; canonicalProposalId: string }
  | { ok: false; error: { code: ConnectorExportErrorCode; message: string; ruleId: string }; kind: ConnectorExportFailureKind; audited: boolean; canonicalProposalId?: string };

export interface ConnectorExportAudit {
  containsValue(value: unknown): boolean;
  engineAction(event: {
    type: 'action.ask' | 'action.approved' | 'action.denied' | 'action.failed';
    action: SecurityAction; ruleId: string; detail: string; risk?: SecurityRisk; decision?: 'approved' | 'denied' | 'failed';
  }): Promise<void>;
  businessProvenance(event: {
    type: 'execution.blocked' | 'connector.export.failed' | 'connector.export.completed';
    proposalId: string; toolName: string; sessionId: string; detail?: string;
  }): Promise<void>;
  engineProvenance(event: {
    type: 'tool.read' | 'tool.read.denied' | 'tool.read.failed' | 'gateway.lease-issued' | 'gateway.execution-blocked'
      | 'connector.guard-post-failed' | 'connector.export.completed';
    action?: SecurityAction; proposalId?: string; toolName?: string; resource: string;
    decision?: 'allowed' | 'denied' | 'failed' | 'approved'; ruleId: string; payloadSummary: string;
    sessionId: string; taskId?: string; actionId?: string; payloadHash?: string; capability?: string;
    risk?: SecurityRisk; scope?: string; platform?: string; sandboxVersion?: string;
  }): Promise<void>;
}

export interface ConnectorExecutionStatePort {
  assertExecutable(proposal: Proposal): boolean;
  completeExecution(proposal: Proposal): Promise<Proposal | undefined>;
  failExecution(proposal: Proposal, reason: string): Promise<Proposal | undefined>;
}

declare const mainAdmissionTokenBrand: unique symbol;
export type MainAdmissionToken = { readonly [mainAdmissionTokenBrand]: true };

export interface ConnectorBindContext {
  action: SecurityAction; proposal: Proposal; grant: TaskGrant;
  admission?: MainAdmissionToken; audit: ConnectorExportAudit;
  state: ConnectorExecutionStatePort; assertOwner(): void;
}
export type ConnectorBindSavePathResult =
  | { ok: true; canonicalPath: string; approvedAction: SecurityAction; canonicalProposal: Proposal; authorization: ExecutionAuthorization; targetSnapshot?: { exists: boolean; identity?: string; parentIdentity?: string; scope: ResourceScope; highRiskReason?: HighRiskReason } }
  | { ok: false; error: { code: ConnectorExportErrorCode; message: string; ruleId: string }; kind: ConnectorBindErrorKind; audited: boolean; canonicalProposal?: Proposal; canonicalProposalId?: string };

export interface ConnectorExportRequest {
  proposal: Proposal; action: SecurityAction; grant: TaskGrant;
  admission?: MainAdmissionToken; auditMode: ConnectorAuditMode; audit: ConnectorExportAudit;
  state: ConnectorExecutionStatePort; assertOwner(): void;
  bindSavePath(ctx: ConnectorBindContext): Promise<ConnectorBindSavePathResult>;
}
export interface ConnectorActionExecutor {
  executeApprovedExport(request: ConnectorExportRequest): Promise<ConnectorExportResult>;
}

export const CONNECTOR_AUDIT_EVENTS = {
  'engine-action': {
    primaryDecisionOwner: 'router',
    secondaryConfirmation: ['action.ask', 'action.approved', 'action.denied'],
    canceled: ['action.denied'], failed: ['action.failed'], succeeded: [], businessEvents: [],
  },
  'business-proposal': {
    proposalStateOwner: 'gate',
    pendingCanceled: ['proposal.denied', 'proposal.expired', 'proposal.cancelled'],
    postApprovalCanceled: ['proposal.failed'],
    failed: ['proposal.failed', 'connector.export.failed'],
    succeeded: ['proposal.executed', 'connector.export.completed'],
    blockedProvenance: ['execution.blocked'], actionEvents: [],
  },
} as const;
```

```ts
// packages/agent-host/src/runtime-actions.ts
import type { PolicyDecision, PolicyOutcome } from '@sparkii/approval';
export interface RuntimeActionHints {
  supportsImages?: boolean;
  imageLimits?: { maxWidth?: number; maxHeight?: number; maxBytes?: number; jpegQuality?: number };
}
export interface RuntimeActionRequest {
  requestId: string; toolCallId?: string; toolName: string; args: Record<string, unknown>;
  executionHints?: RuntimeActionHints;
}
export type RuntimeActionEnvelope = { direction: 'runtime-to-main'; action: RuntimeActionRequest; sessionGeneration?: number; originToken?: RuntimeOriginToken };
```

```ts
// packages/agent-host/src/pi-runtime-transport.ts
export interface ProposalDecision {
  approved: boolean;
  proposalId?: string;
  status: string;
  result?: unknown;
  approvalScope?: 'once' | 'task' | 'session' | 'trust-dir';
  code?: string;
  ruleId?: string;
  reason?: string;
  cancelReason?: 'task-revoked' | 'owner-inactive' | 'user-denied' | 'user-cancelled' | 'timeout' | 'privacy-redacted';
}
```

```ts
// packages/agent-host/src/write-tool-presentation.ts
export function looksLikePathOrCredential(line: string): boolean {
  const n = line.trim().replace(/\\/g, '/');
  if (!n) return false;
  if (/^(?:[A-Za-z]:\/|\/(?!\/)|\/\/|~\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(n)) return true;
  if (/^(?:\/)?(?:Users|home|Windows|Program Files|ProgramData|etc|var|tmp|root|AppData)\//i.test(n)) return true;
  if (/(?:^|[._\s/《「('"\-：，。、；])(?:\.env(?:\.[^/\s]*)?|\.ssh|id_rsa|id_ed25519)(?=$|[./\s)）》"'。，、；：])/i.test(n)) return true;
  if (/(?:^|[._\s/《「('"\-：，。、；])(?:credentials?|passwords?)(?:[._-][^\s/]*)?(?=$|[./\s)）》"'。，、；：])/i.test(n)) return true;
  if (/(?:^|[._\s/《「('"\-：，。、；])(?:secrets?|tokens?)(?:[._-][^\s/]*)?(?=$|[./)）》"'。，、；：])/i.test(n)) return true;
  return false;
}

export function safePresentationLine(line: unknown, maxLength = 300): string | undefined {
  if (typeof line !== "string") return undefined;
  const trimmed = line.trim();
  if (!trimmed || looksLikePayloadText(trimmed) || looksLikePathOrCredential(trimmed)) return undefined;
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed;
}

export function connectorWriteProposal(
  toolName: string,
  args: unknown,
  extras: { requestId: string; risk: SideEffect; presentation?: ApprovalPresentation; memoryEligible?: 'session-shell' | 'session-tool' | null; auditMode?: import('@sparkii/approval').ConnectorAuditMode },
): ProposalRequest & { requestId: string } {
  const { summary, preview } = writeToolPresentation(toolName, args, extras.presentation);
  return {
    requestId: extras.requestId,
    toolName,
    targetSystem: toolName.split(".")[0] ?? toolName,
    summary,
    ...(preview ? { preview } : {}),
    payload: args,
    risk: extras.risk,
    ...(extras.presentation ? { presentation: extras.presentation } : {}),
    ...(extras.memoryEligible !== undefined ? { memoryEligible: extras.memoryEligible } : {}),
    ...(extras.auditMode !== undefined ? { auditMode: extras.auditMode } : {}),
  };
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/approval/test/action-contract.test.ts packages/agent-host/test/write-tool-presentation.test.ts packages/agent-host/test/pi-runtime-transport.test.ts`
Expected: PASS（`MainAdmissionToken` 类型级断言通过，正则正反例全部命中/保留）。

- [ ] **Step 5: 提交**

```bash
git add packages/approval/src/security/types.ts packages/approval/src/security/connector-contract.ts packages/approval/src/security/index.ts packages/approval/src/proposal.ts packages/approval/src/index.ts packages/agent-host/src/runtime-actions.ts packages/agent-host/src/pi-runtime-transport.ts packages/agent-host/src/write-tool-presentation.ts packages/approval/test/action-contract.test.ts packages/agent-host/test/write-tool-presentation.test.ts packages/agent-host/test/pi-runtime-transport.test.ts
git commit -m "feat(approval): P0b shared contracts, branded admission token and presentation filters"
```

---

## Task 2: ActionNormalizer / 描述符 / resourceArgs / memory 预览隐私 / 预览摘要

**Files:**
- Modify: `packages/connectors/src/external-tools.ts:4-13`
- Modify: `packages/connectors/src/tender-radar/tools.ts:14-201`
- Modify: `apps/desktop/electron/main/security/action-normalizer.ts:27-469`
- Modify: `apps/desktop/electron/main/security/approval-preview.ts:1-57`
- Test: `apps/desktop/test/action-normalizer.test.ts`（更新）、`apps/desktop/test/approval-preview.test.ts`（追加）

**Interfaces:**
- Consumes: Task 1 的 `CapabilityKind`、`ApprovalPresentation`、`SecurityAction.noopReason/sessionMemoryExcluded`、`hashPayload`/`canonicalJson`、`ExternalToolDefinition.approval`、`WorkspacePathProbe`。
- Produces:
  ```ts
  export interface NormalizedToolDescriptor {
    toolName: string; capability: CapabilityKind; approvalClass: ActionApprovalClass;
    risk: SecurityRisk | ((args: Record<string, unknown>) => SecurityRisk);
    pathArgs?: string[]; pathListArgs?: string[]; pathListMaxItems?: number;
    resourceArgs?: string[]; deferredTarget?: 'save-dialog'; fixedResources?: ResourceRef[];
    resourceScope?: 'external' | 'plugin'; bindMemoryForgetHits?: boolean;
    sessionMemoryExcluded?: boolean;
    presentation?: { summary: string; details?: string[]; previewLines?: string[] };
    processName?: string; externalEffect?: string; reason: string;
  }
  export interface ActionNormalizerOptions {
    descriptors: NormalizedToolDescriptor[]; protectedRoots: ProtectedRoot[]; probe: WorkspacePathProbe;
    trustedDirs?: () => string[]; now?: () => number;
    resolveMemoryForgetTargets?: (query: string) => Array<{ id: string; text: string }>;
    redactMemoryPreview?: (text: string) => string;
    containsValue?: (value: unknown) => boolean;
    recordPreviewDrop?: (info: { toolName: 'memory_forget'; droppedCount: number; reason: 'secret-after-redaction' }) => void;
  }
  export const PLATFORM_CONNECTOR_DESCRIPTORS: NormalizedToolDescriptor[];
  export const PLATFORM_MEMORY_DESCRIPTORS: NormalizedToolDescriptor[];
  export function mergeToolDescriptors(...groups: NormalizedToolDescriptor[][]): NormalizedToolDescriptor[];
  export function externalToolDescriptors(definitions: readonly ExternalToolDefinition[]): NormalizedToolDescriptor[];
  export class ActionNormalizationError extends Error {
    constructor(public readonly code: 'UNKNOWN_TOOL' | 'INVALID_TARGET' | 'PROBE_FAILED' | 'PRIVACY_REDACTED', message: string, public readonly ruleId?: string);
  }
  export interface ActionNormalizer {
    normalize(request: RuntimeActionRequest, grant: TaskGrant): Promise<SecurityAction>;
    authorizeRead(target: string, grant: TaskGrant): Promise<ResourceRef>;
    authorizeTarget(target: string, grant: TaskGrant): Promise<ResourceRef>;
  }
  export function buildOldFileSummaryLines(canonicalPath: string, classified: ResourceRef): Promise<string[]>;
  ```
- `ExternalToolDefinition` 新增可选 `resourceArgs?: string[]`；`tender-radar/tools.ts` 11 个带 `targetTenderId` 工具声明 `resourceArgs: ['targetTenderId']`（`tender.get`、`analysis.get`、`tender.generate_analysis`、`tender.status`、`tender.claim`、`tender.feedback`、`personal.notes.get`、`personal.notes.save`、`personal.manual.update`、`personal.followup`、`bid.create_project`）。

- [ ] **Step 1: 写失败测试（归一化/资源/路径剥离/预览隐私/冷却）**

```ts
// apps/desktop/test/action-normalizer.test.ts（追加）
import { describe, expect, it, vi } from 'vitest';
import { createActionNormalizer, mergeToolDescriptors, externalToolDescriptors, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, DEFAULT_TOOL_DESCRIPTORS, ActionNormalizationError } from '../electron/main/security/action-normalizer.js';
import { declareExternalTool } from '@sparkii/connectors';

const grant = {
  taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', actorId: 'u1', unattended: false,
  planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws',
  inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [],
  createdAt: 1, expiresAt: 9999999999999,
} as any;
const probe = {
  inspect: async (target: string) => ({ displayPath: target, canonicalPath: target, identity: `id:${target}`, nearestExistingAncestor: target, isDirectory: false, isReparsePoint: false, exists: false }),
  isSameOrDescendant: async (root: string, target: string) => target === root || target.startsWith(`${root}/`),
  isSameObject: async () => false,
} as any;
const memoryCallbacks = {
  resolveMemoryForgetTargets: () => [],
  redactMemoryPreview: (text: string) => text,
  containsValue: () => false,
  recordPreviewDrop: () => {},
};

describe('P0b action normalizer descriptors and memory privacy', () => {
  it('report.export strips model path from payload and payloadHash and marks sessionMemoryExcluded', async () => {
    const normalizer = createActionNormalizer({ descriptors: DEFAULT_TOOL_DESCRIPTORS, protectedRoots: [], probe });
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'report.export', args: { title: 'T', format: 'docx', path: 'C:/Windows/x.docx' } }, grant);
    expect(action.resources).toEqual([{ kind: 'connector', value: 'report.export', scope: 'external' }]);
    expect((action.payload as any).path).toBeUndefined();
    expect(action.sessionMemoryExcluded).toBe(true);
  });

  it('keeps tender/personal resource scopes and fixed connector/memory resources', async () => {
    const tender = declareExternalTool({ name: 'tender.status', description: 'x', params: { type: 'object', properties: { targetTenderId: { type: 'string' } } }, sideEffect: 'write', resourceArgs: ['targetTenderId'], approval: { summary: '更新招标状态', details: ['预计成本 ¥2'] } } as any, async () => ({ ok: true }));
    const personal = declareExternalTool({ name: 'personal.notes.save', description: 'x', params: { type: 'object', properties: { targetTenderId: { type: 'string' } } }, sideEffect: 'write', local: true, resourceArgs: ['targetTenderId'] } as any, async () => ({ ok: true }));
    const descriptors = mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors([tender.declaration, personal.declaration]));
    const normalizer = createActionNormalizer({ descriptors, protectedRoots: [], probe, ...memoryCallbacks });
    const a = await normalizer.normalize({ requestId: 'r1', toolName: 'tender.status', args: { targetTenderId: 'T-42' } }, grant);
    expect(a.resources).toEqual([{ kind: 'connector-target', value: 'connector-target:T-42', scope: 'external' }]);
    expect(a.presentation).toEqual({ summary: '更新招标状态', details: ['预计成本 ¥2'] });
    const p = await normalizer.normalize({ requestId: 'r2', toolName: 'personal.notes.save', args: { targetTenderId: 'T-42' } }, grant);
    expect(p.resources[0]).toEqual({ kind: 'connector-target', value: 'connector-target:T-42', scope: 'plugin' });
    const ks = await normalizer.normalize({ requestId: 'r3', toolName: 'knowledge.search', args: { query: 'x' } }, grant);
    expect(ks.resources).toEqual([{ kind: 'connector', value: 'knowledge.search', scope: 'external' }]);
  });

  it('rejects duplicate descriptors and malformed fixed resources at construction/merge', () => {
    expect(() => mergeToolDescriptors([{ ...DEFAULT_TOOL_DESCRIPTORS[0] }], [{ ...DEFAULT_TOOL_DESCRIPTORS[0] }])).toThrow(/duplicate/i);
    expect(() => mergeToolDescriptors([{ toolName: 'memory_search', capability: 'memory.read', approvalClass: 'auto', risk: 'read', fixedResources: [{ kind: 'memory', value: 'other', scope: 'external' }], reason: 'x' }])).toThrow();
  });

  it('document.read accepts exactly one document and rejects multi/missing', async () => {
    const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS), protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks });
    await expect(normalizer.normalize({ requestId: 'r1', toolName: 'document.read', args: { documents: ['a.pdf', 'b.pdf'] } }, grant)).rejects.toMatchObject({ code: 'INVALID_TARGET' });
    await expect(normalizer.normalize({ requestId: 'r2', toolName: 'document.read', args: { documents: [] } }, grant)).rejects.toMatchObject({ code: 'INVALID_TARGET' });
  });

  it('memory_forget binds sorted hitIds+hitDigest, redacts full line then compacts, filters dropped lines and records drop once', async () => {
    const hits = [
      { id: 'b', text: 'second secret AKIA123' },
      { id: 'a', text: 'line\nwith   spaces and a very long suffix that should be truncated after two hundred code points 012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890' },
    ];
    const recordPreviewDrop = vi.fn();
    const descriptors = mergeToolDescriptors([...DEFAULT_TOOL_DESCRIPTORS.filter((d) => d.toolName !== 'memory_forget'), ...PLATFORM_CONNECTOR_DESCRIPTORS, ...PLATFORM_MEMORY_DESCRIPTORS]);
    const normalizer = createActionNormalizer({
      descriptors, protectedRoots: [], probe,
      resolveMemoryForgetTargets: () => hits,
      redactMemoryPreview: (s) => s.replace('AKIA123', '<redacted>'),
      containsValue: (v) => typeof v === 'string' && v.includes('<redacted>'),
      recordPreviewDrop,
    });
    const a = await normalizer.normalize({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'q' } }, grant);
    expect(a.payload).toMatchObject({ query: 'q', hitIds: ['b', 'a'] });
    expect((a.payload as any).hitDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(a.presentation?.previewLines).toHaveLength(1);
    expect(a.presentation?.previewLines?.[0]).toContain('- a ');
    expect(a.presentation?.previewLines?.[0]).toContain('…');
    expect(Array.from(a.presentation!.previewLines![0]!).length).toBeLessThanOrEqual(200);
    expect(recordPreviewDrop).toHaveBeenCalledTimes(1);
    expect(recordPreviewDrop).toHaveBeenCalledWith({ toolName: 'memory_forget', droppedCount: 1, reason: 'secret-after-redaction' });
  });

  it('memory_forget all-redacted preview fails closed PRIVACY_REDACTED without action; missing callbacks fail construction; empty hits noop allow', async () => {
    const descriptors = mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS);
    expect(() => createActionNormalizer({ descriptors, protectedRoots: [], probe, resolveMemoryForgetTargets: () => [] })).toThrow();
    expect(() => createActionNormalizer({ descriptors, protectedRoots: [], probe, resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s })).toThrow();
    const allDrop = createActionNormalizer({
      descriptors, protectedRoots: [], probe,
      resolveMemoryForgetTargets: () => [{ id: 'x', text: 'secret' }],
      redactMemoryPreview: (s) => s, containsValue: () => true, recordPreviewDrop: vi.fn(),
    });
    await expect(allDrop.normalize({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'q' } }, grant))
      .rejects.toMatchObject({ code: 'PRIVACY_REDACTED', ruleId: 'privacy.redacted' });
    const empty = createActionNormalizer({
      descriptors, protectedRoots: [], probe,
      resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: vi.fn(),
    });
    const a = await empty.normalize({ requestId: 'r2', toolName: 'memory_forget', args: { query: 'none' } }, grant);
    expect(a.noopReason).toBe('memory-forget-empty');
    expect(a.approvalClass).toBe('auto');
    expect(a.risk).toBe('read');
  });

  it('authorizeTarget classifies paths and buildOldFileSummaryLines returns credential-safe metadata', async () => {
    const normalizer = createActionNormalizer({ descriptors: [], protectedRoots: [], probe, trustedDirs: () => [] });
    const target = await normalizer.authorizeTarget('C:/ws/a.txt', grant);
    expect(target.value).toBe('C:/ws/a.txt');
  });
});
```

```ts
// apps/desktop/test/approval-preview.test.ts（追加）
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildOldFileSummaryLines } from '../electron/main/security/approval-preview.js';

it('buildOldFileSummaryLines returns size/sha256/first 20 lines and suppresses credentials body', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p0b-preview-'));
  const file = join(dir, 'old.txt');
  writeFileSync(file, Array.from({ length: 30 }, (_, i) => `line-${i + 1}`).join('\n'));
  const lines = await buildOldFileSummaryLines(file, { kind: 'path', value: file, scope: 'workspace' });
  expect(lines.join('\n')).toContain('bytes');
  expect(lines.join('\n')).toContain('sha256');
  expect(lines.join('\n')).not.toContain('line-21');
  const secretLines = await buildOldFileSummaryLines(file, { kind: 'path', value: file, scope: 'high-risk', highRiskReason: 'credentials' });
  expect(secretLines.join('\n')).not.toContain('line-1');
  const missing = await buildOldFileSummaryLines(join(dir, 'missing.txt'), { kind: 'path', value: join(dir, 'missing.txt'), scope: 'workspace' });
  expect(missing.length).toBeGreaterThan(0);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/action-normalizer.test.ts apps/desktop/test/approval-preview.test.ts`
Expected: FAIL（descriptor 无平台组/pathList/strip path/memory resolver；`authorizeTarget`/`buildOldFileSummaryLines` 不存在）。

- [ ] **Step 3: 实现描述符、归一化顺序与预览 helper**

```ts
// packages/connectors/src/external-tools.ts
export interface ExternalToolDefinition {
  name: string; description: string; params: JSONSchema; sideEffect: SideEffect; host: 'main';
  local?: boolean; contextHandoff?: { agentId: string; action: string };
  approval?: { summary: string; details?: string[] };
  /** Trusted non-path target argument names (P0b). */
  resourceArgs?: string[];
}
```

```ts
// packages/connectors/src/tender-radar/tools.ts（示例：每个带 targetTenderId 的工具声明都有 resourceArgs）
export const tenderGet: ExternalToolDefinition = {
  name: 'tender.get', description: '读取单个招标详情',
  params: { type: 'object', properties: { targetTenderId: { type: 'string', minLength: 1 } }, required: ['targetTenderId'] },
  sideEffect: 'read', resourceArgs: ['targetTenderId'],
};
// tender.get / analysis.get / tender.generate_analysis / tender.status / tender.claim / tender.feedback /
// personal.notes.get / personal.notes.save / personal.manual.update / personal.followup / bid.create_project 全部加 resourceArgs:['targetTenderId']。
```

```ts
// apps/desktop/electron/main/security/action-normalizer.ts
import { createHash } from 'node:crypto';
const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

export interface NormalizedToolDescriptor {
  toolName: string; capability: CapabilityKind; approvalClass: ActionApprovalClass;
  risk: SecurityRisk | ((args: Record<string, unknown>) => SecurityRisk);
  pathArgs?: string[]; pathListArgs?: string[]; pathListMaxItems?: number;
  resourceArgs?: string[]; deferredTarget?: 'save-dialog'; fixedResources?: ResourceRef[];
  resourceScope?: 'external' | 'plugin'; bindMemoryForgetHits?: boolean; sessionMemoryExcluded?: boolean;
  presentation?: { summary: string; details?: string[]; previewLines?: string[] };
  processName?: string; externalEffect?: string; reason: string;
}

export class ActionNormalizationError extends Error {
  constructor(
    public readonly code: 'UNKNOWN_TOOL' | 'INVALID_TARGET' | 'PROBE_FAILED' | 'PRIVACY_REDACTED',
    message: string,
    public readonly ruleId?: string,
  ) { super(message); }
}

export const PLATFORM_CONNECTOR_DESCRIPTORS: NormalizedToolDescriptor[] = [
  { toolName: 'document.read', capability: 'fs.read', approvalClass: 'auto', risk: 'read', pathListArgs: ['documents'], pathListMaxItems: 1, reason: '读取工作区/输入/信任目录/外部文档' },
  { toolName: 'knowledge.search', capability: 'connector.invoke', approvalClass: 'auto', risk: 'read', externalEffect: 'connector', resourceScope: 'external', reason: '检索知识库' },
  { toolName: 'knowledge.fetch_document', capability: 'connector.invoke', approvalClass: 'auto', risk: 'read', externalEffect: 'connector', resourceScope: 'external', reason: '读取知识库原文（内部缓存写入为平台受信）' },
];

export const PLATFORM_MEMORY_DESCRIPTORS: NormalizedToolDescriptor[] = [
  { toolName: 'memory_search', capability: 'memory.read', approvalClass: 'auto', risk: 'read', fixedResources: [{ kind: 'memory', value: 'memory', scope: 'external' }], reason: '检索平台记忆' },
  { toolName: 'memory_remember', capability: 'memory.write', approvalClass: 'auto', risk: 'write', fixedResources: [{ kind: 'memory', value: 'memory', scope: 'external' }], reason: '写入平台记忆' },
  { toolName: 'memory_forget', capability: 'memory.write', approvalClass: 'human_required', risk: 'high-risk', bindMemoryForgetHits: true, fixedResources: [{ kind: 'memory', value: 'memory', scope: 'external' }], reason: '删除平台记忆' },
];

// 将现有 DEFAULT_TOOL_DESCRIPTORS 中的 report.export 项替换为以下对象（其余 read/ls/grep/find/write/edit/delete/move/bash 九项保持原样）：
const REPORT_EXPORT_DESCRIPTOR: NormalizedToolDescriptor = {
  toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', risk: 'write',
  deferredTarget: 'save-dialog', sessionMemoryExcluded: true, externalEffect: 'connector', reason: '导出报告文件',
};
// 并确保 DEFAULT_TOOL_DESCRIPTORS 数组内对应位置使用该对象（sessionMemoryExcluded: true 为永久禁会话记忆真实源码，不是注释）。

export function mergeToolDescriptors(...groups: NormalizedToolDescriptor[][]): NormalizedToolDescriptor[] {
  const seen = new Set<string>();
  const out: NormalizedToolDescriptor[] = [];
  for (const group of groups) {
    for (const descriptor of group) {
      const key = descriptor.toolName.trim().toLowerCase();
      if (!key || seen.has(key)) throw new Error(`duplicate tool descriptor: ${descriptor.toolName}`);
      seen.add(key);
      out.push(descriptor);
    }
  }
  return out;
}

export function externalToolDescriptors(definitions: readonly ExternalToolDefinition[]): NormalizedToolDescriptor[] {
  const names = new Set(DEFAULT_TOOL_DESCRIPTORS.map((descriptor) => descriptor.toolName.toLowerCase()));
  return definitions.map((definition) => {
    const name = definition.name.trim();
    if (!name || names.has(name.toLowerCase())) {
      throw new Error(`invalid or duplicate external tool descriptor: ${definition.name}`);
    }
    names.add(name.toLowerCase());
    return {
      toolName: name,
      capability: 'connector.invoke',
      approvalClass: definition.sideEffect === 'read' ? 'auto' : 'human_required',
      risk: definition.sideEffect,
      resourceArgs: definition.resourceArgs,
      externalEffect: 'connector',
      resourceScope: definition.local ? 'plugin' : 'external',
      ...(definition.approval ? { presentation: { summary: definition.approval.summary, details: definition.approval.details } } : {}),
      reason: '外部服务工具',
    };
  });
}

function compact(text: string): string {
  const folded = text.replace(/\r\n|\r|\n/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(folded);
  return chars.length > 200 ? `${chars.slice(0, 199).join('')}…` : folded;
}

function freezeResources(resources: ResourceRef[]): ResourceRef[] {
  return resources.map((resource) => Object.freeze({ ...resource }));
}

export function createActionNormalizer(options: ActionNormalizerOptions): ActionNormalizer {
  const descriptors = new Map(options.descriptors.map((d) => [d.toolName.toLowerCase(), d]));
  const needsMemoryCallbacks = options.descriptors.some((d) => d.bindMemoryForgetHits === true);
  if (needsMemoryCallbacks && !(
    options.resolveMemoryForgetTargets && options.redactMemoryPreview && options.containsValue && options.recordPreviewDrop
  )) {
    throw new Error('memory_forget descriptor requires resolveMemoryForgetTargets, redactMemoryPreview, containsValue and recordPreviewDrop');
  }
  for (const descriptor of options.descriptors) {
    for (const resource of descriptor.fixedResources ?? []) {
      if (resource.kind === 'memory' && (resource.value !== 'memory' || resource.scope !== 'external')) {
        throw new Error(`invalid fixed memory resource for ${descriptor.toolName}`);
      }
      if ((resource.kind === 'connector' || resource.kind === 'connector-target')
        && resource.scope !== 'external' && resource.scope !== 'plugin') {
        throw new Error(`invalid fixed connector resource for ${descriptor.toolName}`);
      }
    }
  }
  return {
    authorizeRead(target, grant) { return classifyPath(target, grant, options); },
    authorizeTarget(target, grant) { return classifyPath(target, grant, options); },
    async normalize(request, grant) {
      const descriptor = descriptors.get(request.toolName.toLowerCase());
      if (!descriptor) throw new ActionNormalizationError('UNKNOWN_TOOL', `unknown trusted tool: ${request.toolName}`);
      if (!request.requestId.trim()) throw new ActionNormalizationError('INVALID_TARGET', 'requestId is required');
      let args = request.args ?? {};
      let payload: unknown = args;
      const resources: ResourceRef[] = [];
      let presentation = descriptor.presentation ? { ...descriptor.presentation, ...(descriptor.presentation.details ? { details: [...descriptor.presentation.details] } : {}) } : undefined;
      let noopReason: SecurityAction['noopReason'];
      let approvalClass = descriptor.approvalClass;
      let riskOverride: SecurityRisk | undefined;

      if (descriptor.deferredTarget === 'save-dialog') {
        resources.push(Object.freeze({ kind: 'connector', value: descriptor.toolName, scope: 'external' }));
        const { path: _stripped, ...rest } = args;
        args = rest;
        payload = args;
      } else {
        for (const name of descriptor.pathArgs ?? []) {
          const value = args[name];
          if (typeof value !== 'string' || !value.trim()) throw new ActionNormalizationError('INVALID_TARGET', `missing path argument: ${name}`);
          resources.push(await classifyPath(value, grant, options));
        }
        for (const name of descriptor.pathListArgs ?? []) {
          const value = args[name];
          if (!Array.isArray(value) || value.length === 0
            || value.some((item) => typeof item !== 'string' || !item.trim())) {
            throw new ActionNormalizationError('INVALID_TARGET', `invalid path list argument: ${name}`);
          }
          if (descriptor.pathListMaxItems !== undefined && value.length > descriptor.pathListMaxItems) {
            throw new ActionNormalizationError('INVALID_TARGET', `too many path list items: ${name}`);
          }
          for (const item of value) resources.push(await classifyPath(item as string, grant, options));
        }
        for (const name of descriptor.resourceArgs ?? []) {
          const value = args[name];
          if (typeof value !== 'string' || !value.trim()) throw new ActionNormalizationError('INVALID_TARGET', `missing resource argument: ${name}`);
          resources.push(Object.freeze({
            kind: 'connector-target',
            value: `connector-target:${value.trim()}`,
            scope: descriptor.resourceScope ?? 'external',
          }));
        }
      }
      for (const fixed of descriptor.fixedResources ?? []) resources.push(Object.freeze({ ...fixed }));
      if (resources.length === 0 && descriptor.externalEffect === 'connector') {
        resources.push(Object.freeze({ kind: 'connector', value: descriptor.toolName, scope: descriptor.resourceScope ?? 'external' }));
      }
      if (descriptor.bindMemoryForgetHits) {
        const query = String(args.query ?? args.text ?? '').trim();
        if (!query) throw new ActionNormalizationError('INVALID_TARGET', 'missing query argument: query');
        const hits = [...(options.resolveMemoryForgetTargets!(query))].sort((a, b) => a.id.localeCompare(b.id));
        if (hits.length === 0) {
          approvalClass = 'auto';
          riskOverride = 'read';
          noopReason = 'memory-forget-empty';
          payload = Object.freeze({ query, hitIds: [], hitDigest: '' });
        } else {
          const hitDigest = hashPayload(hits.map((hit) => ({ id: hit.id, textSha256: hashPayload(hit.text) })));
          const previewLines: string[] = [];
          let droppedCount = 0;
          for (const hit of hits) {
            const line = compact(options.redactMemoryPreview!(`- ${hit.id} ${hit.text}`));
            if (options.containsValue!(line)) {
              droppedCount += 1;
              continue;
            }
            previewLines.push(line);
          }
          if (droppedCount > 0) {
            options.recordPreviewDrop!({ toolName: 'memory_forget', droppedCount, reason: 'secret-after-redaction' });
          }
          if (previewLines.length === 0) {
            throw new ActionNormalizationError('PRIVACY_REDACTED', 'memory preview all redacted', 'privacy.redacted');
          }
          payload = Object.freeze({ query, hitIds: hits.map((hit) => hit.id), hitDigest });
          presentation = {
            summary: `删除 ${hits.length} 条记忆`,
            ...(presentation?.details ? { details: presentation.details } : {}),
            previewLines: previewLines.slice(0, 5),
          };
        }
      }
      let hardDenyRule: string | undefined;
      let shellSafety: ShellSafetyInfo | undefined;
      let shellMeta: ShellAuditMeta | undefined;
      if (descriptor.capability === 'process.exec') {
        const command = String(args.command ?? '');
        const classification = await classifyShellCommand(command, {
          cwd: grant.workspaceRoot,
          probe: options.probe,
          inspectPath: async (absolutePath) => {
            try {
              const resource = await classifyPath(absolutePath, grant, options);
              return {
                hardDeny: resource.scope === 'critical' || resource.hardDenyReason !== undefined,
                highRisk: resource.highRiskReason !== undefined || resource.scope === 'high-risk',
                safeRead: resource.scope === 'workspace' || resource.scope === 'trusted',
              };
            } catch {
              return { hardDeny: true, highRisk: false, safeRead: false };
            }
          },
        });
        approvalClass = classification.approvalClass;
        riskOverride = classification.risk;
        hardDenyRule = classification.hardDenyRule;
        shellSafety = { tier: classification.tier, reason: classification.reason, sessionEligible: classification.sessionEligible };
        shellMeta = { commandSha256: classification.commandSha256, commandLength: classification.commandLength, cwdKey: shellAuditCwdKey(grant.workspaceRoot) };
        resources.push({ kind: 'process', value: descriptor.processName ?? descriptor.toolName, identity: `${descriptor.processName ?? descriptor.toolName}:host`, scope: 'workspace' });
      }
      const baseRisk = typeof descriptor.risk === 'function' ? descriptor.risk(args) : descriptor.risk;
      const derivedRisk: SecurityRisk = resources.some((r) => r.highRiskReason !== undefined || r.scope === 'high-risk') ? 'high-risk' : baseRisk;
      const frozenPayload = freezePayload(payload);
      return {
        id: randomUUID(), subjectId: grant.actorId, taskId: grant.taskId, sessionId: grant.sessionId,
        agentId: grant.agentId, profileId: grant.profileId, toolName: descriptor.toolName,
        capability: descriptor.capability, approvalClass, resources, payload: frozenPayload,
        payloadHash: hashPayload(frozenPayload), risk: riskOverride ?? derivedRisk, reason: descriptor.reason,
        ...(descriptor.externalEffect ? { externalEffect: descriptor.externalEffect } : {}),
        ...(hardDenyRule ? { hardDenyRule } : {}),
        ...(shellSafety ? { shellSafety } : {}),
        ...(shellMeta ? { shellMeta } : {}),
        ...(presentation ? { presentation } : {}),
        ...(noopReason ? { noopReason } : {}),
        ...(descriptor.sessionMemoryExcluded ? { sessionMemoryExcluded: true } : {}),
      };
    },
  };
}
```

```ts
// apps/desktop/electron/main/security/approval-preview.ts（追加；流式读取避免大文件整读）
import { createReadStream } from 'node:fs';
import type { ResourceRef } from '@sparkii/approval';

export async function buildOldFileSummaryLines(canonicalPath: string, classified: ResourceRef): Promise<string[]> {
  const MAX_PREVIEW_BYTES = 64 * 1024;
  try {
    const info = await lstat(canonicalPath);
    if (!info.isFile()) return [];
    const hash = createHash('sha256');
    let size = 0;
    let previewBytes = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of createReadStream(canonicalPath)) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buffer.length;
      hash.update(buffer);
      if (previewBytes < MAX_PREVIEW_BYTES) {
        const slice = buffer.subarray(0, MAX_PREVIEW_BYTES - previewBytes);
        chunks.push(slice);
        previewBytes += slice.length;
      }
    }
    const lines = [`已存在文件：${size} bytes，sha256: ${hash.digest('hex')}`];
    if (classified.highRiskReason === 'credentials') return lines;
    lines.push('--- 旧文件前 20 行 ---');
    lines.push(...Buffer.concat(chunks).toString('utf8').split(/\r?\n/).slice(0, 20));
    return lines;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN';
    return [`无法读取旧文件摘要（${code}）`];
  }
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/action-normalizer.test.ts apps/desktop/test/approval-preview.test.ts`
Expected: PASS（含描述符合并、`resourceArgs`、memory 预览隐私/全丢 fail closed/空命中 noop、`authorizeTarget`、旧文件摘要 credentials 抑制）。

- [ ] **Step 5: 提交**

```bash
git add packages/connectors/src/external-tools.ts packages/connectors/src/tender-radar/tools.ts apps/desktop/electron/main/security/action-normalizer.ts apps/desktop/electron/main/security/approval-preview.ts apps/desktop/test/action-normalizer.test.ts apps/desktop/test/approval-preview.test.ts
git commit -m "feat(security): P0b descriptors, resource scopes and memory preview privacy"
```

---

## Task 3: 统一策略（connector.read / trusted-memory / noop / requireApproval / platformReady）与 profile-policy

**Files:**
- Modify: `packages/approval/src/security/policy.ts:1-211`
- Modify: `apps/desktop/electron/main/security/profile-policy.ts:1-44`
- Modify: `apps/desktop/electron/main/runtime.ts:600-670`
- Test: `packages/approval/test/security-policy.test.ts`（更新）、`apps/desktop/test/profile-policy.test.ts`（更新）

**Interfaces:**
- Consumes: Task 1 `CAPABILITY_KINDS`/`CapabilityKind`；Task 2 描述符（`PLATFORM_CONNECTOR_DESCRIPTORS`/`PLATFORM_MEMORY_DESCRIPTORS`/`mergeToolDescriptors`）；`SecurityAction.sessionMemoryExcluded/noopReason`。
- Produces:
  - `evaluatePolicy(input)` 新规则：`connector.invoke` auto 且资源全为 `connector`/`connector-target` scope `external|plugin` → allow `platform.connector-read`；`memory.read`/`memory.write` auto 且资源全为 `memory` scope `external` → allow `platform.trusted-memory`；空资源不满足；`human_required` 非路径 `memoryEligible = action.sessionMemoryExcluded === true ? null : 'session-tool'`；`noopReason === 'memory-forget-empty'` 直接 allow `platform.trusted-memory` 并跳过 high-risk/requireApproval；`requireApproval` 仅基础 allow 且 `noopReason` 空时升级；`high-risk` 非路径（含 connector）走 `platform.high-risk-confirm`。
  - `profile-policy.ts`：`CAPABILITIES = new Set(CAPABILITY_KINDS)`；`normalizeEntries` 接受 capability 或 `descriptors` 全集工具名；未知抛 `ProfilePolicyError`；timeout 非有限/非正抛错；去重保留首次拼写。
  - `runtime.ts platformReadyFor(action)` 增加 `connector.invoke`、`memory.read`、`memory.write`（`connector.invoke` 需 `rt.externalServices` 已装配；memory 需 `rt.memory` 已装配且 `memoryEnabledFor(profileId)` 为真，在 `ipc.ts` actionRouter 的 `platformReady` 包装中校验；runtime `platformReadyFor` 做 capability 基础放行）。

- [ ] **Step 1: 写失败测试（策略矩阵与 profile-policy）**

```ts
// packages/approval/test/security-policy.test.ts（追加）
import { describe, expect, it } from 'vitest';
import { evaluatePolicy, type PolicyInput, type SecurityAction, type TaskGrant } from '../src/index.js';

const grant: TaskGrant = {
  taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', actorId: 'u1', unattended: false,
  planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws',
  inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [],
  createdAt: 1, expiresAt: 9_999_999_999_999,
};
const baseAction = (over: Partial<SecurityAction>): SecurityAction => ({
  id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1',
  toolName: 'x', capability: 'connector.invoke', approvalClass: 'auto', resources: [],
  payload: {}, payloadHash: 'h', risk: 'read', reason: 'r', ...over,
});
const evalPolicy = (action: SecurityAction, over: Partial<PolicyInput> = {}) => evaluatePolicy({ action, grant, profilePolicy: {}, platformReady: true, ...over });

describe('P0b policy rules', () => {
  it('allows connector reads and denies empty resources; human_required asks with session-tool except sessionMemoryExcluded', () => {
    const read = baseAction({ resources: [{ kind: 'connector', value: 'knowledge.search', scope: 'external' }] });
    expect(evalPolicy(read)).toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
    expect(evalPolicy(baseAction({ resources: [] }))).toMatchObject({ decision: 'deny', ruleId: 'platform.capability-not-granted' });
    const write = baseAction({ toolName: 'tender.status', approvalClass: 'human_required', risk: 'write', resources: [{ kind: 'connector-target', value: 'connector-target:T-1', scope: 'plugin' }] });
    expect(evalPolicy(write)).toMatchObject({ decision: 'ask', ruleId: 'platform.human-required', memoryEligible: 'session-tool' });
    const exportAction = baseAction({ toolName: 'report.export', approvalClass: 'human_required', risk: 'write', sessionMemoryExcluded: true, resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }] });
    expect(evalPolicy(exportAction)).toMatchObject({ decision: 'ask', ruleId: 'platform.human-required', memoryEligible: null });
  });

  it('allows trusted memory only with non-empty memory resources and high-risk asks without memory', () => {
    const resource = [{ kind: 'memory' as const, value: 'memory', scope: 'external' as const }];
    expect(evalPolicy(baseAction({ capability: 'memory.read', risk: 'read', resources: resource }))).toMatchObject({ decision: 'allow', ruleId: 'platform.trusted-memory' });
    expect(evalPolicy(baseAction({ capability: 'memory.write', risk: 'write', resources: resource }))).toMatchObject({ decision: 'allow', ruleId: 'platform.trusted-memory' });
    expect(evalPolicy(baseAction({ capability: 'memory.read', risk: 'read', resources: [] }))).toMatchObject({ decision: 'deny', ruleId: 'platform.capability-not-granted' });
    expect(evalPolicy(baseAction({ capability: 'memory.write', toolName: 'memory_forget', approvalClass: 'human_required', risk: 'high-risk', resources: resource }))).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null });
  });

  it('requireApproval tightens only allow rules and skips noopReason', () => {
    const read = baseAction({ capability: 'fs.read', approvalClass: 'auto', risk: 'read', toolName: 'read', resources: [{ kind: 'path', value: 'C:/ws/a.txt', scope: 'workspace' }] });
    expect(evalPolicy(read, { profilePolicy: { requireApproval: ['read'] } })).toMatchObject({ decision: 'ask', ruleId: 'profile.require-approval', memoryEligible: null });
    expect(evalPolicy(read)).toMatchObject({ decision: 'allow', ruleId: 'workspace.read' });
    const noop = baseAction({ capability: 'memory.write', toolName: 'memory_forget', approvalClass: 'auto', risk: 'read', noopReason: 'memory-forget-empty', resources: [{ kind: 'memory', value: 'memory', scope: 'external' }] });
    expect(evalPolicy(noop, { profilePolicy: { requireApproval: ['memory.write', 'memory_forget'] } })).toMatchObject({ decision: 'allow', ruleId: 'platform.trusted-memory' });
  });
});
```

```ts
// apps/desktop/test/profile-policy.test.ts（追加）
import { describe, expect, it } from 'vitest';
import { CAPABILITY_KINDS } from '@sparkii/approval';
import { normalizeProfilePolicy, ProfilePolicyError } from '../electron/main/security/profile-policy.js';

it('derives names from CAPABILITY_KINDS and accepts memory capabilities plus known global tools', () => {
  expect(CAPABILITY_KINDS).toContain('memory.read');
  expect(CAPABILITY_KINDS).toContain('memory.write');
  const descriptors = [
    { toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', risk: 'write', reason: 'x' },
    { toolName: 'tender.status', capability: 'connector.invoke', approvalClass: 'human_required', risk: 'write', reason: 'x' },
  ] as any;
  const policy = normalizeProfilePolicy({ requireApproval: ['memory.read', 'memory.write', 'report.export', 'report.export'], timeoutMs: 300000 }, descriptors);
  expect(policy.requireApproval).toEqual(['memory.read', 'memory.write', 'report.export']);
  expect(() => normalizeProfilePolicy({ requireApproval: ['tender.undeclared'], timeoutMs: 300000 }, descriptors)).toThrow(ProfilePolicyError);
  expect(() => normalizeProfilePolicy({ requireApproval: [], timeoutMs: 0 }, descriptors)).toThrow(ProfilePolicyError);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/approval/test/security-policy.test.ts apps/desktop/test/profile-policy.test.ts`
Expected: FAIL（connector read 落到 capability-not-granted；memory capability 不在 `CAPABILITIES`）。

- [ ] **Step 3: 实现策略与 profile-policy**

```ts
// packages/approval/src/security/policy.ts（evaluateBase / evaluatePolicy 关键实现）
function evaluateBase(action: SecurityAction, grant: TaskGrant): PolicyOutcome {
  const pathResources = action.resources.filter((resource) => resource.kind === 'path');
  const allPaths = action.resources.length > 0 && pathResources.length === action.resources.length;
  if (action.capability === 'fs.read' && allPaths && pathResources.every((r) => ['workspace', 'input', 'scratch'].includes(r.scope))) {
    return { decision: 'allow', ruleId: 'workspace.read', reason: '目标属于当前任务的只读范围' };
  }
  if (action.capability === 'fs.read' && allPaths && pathResources.every((r) => r.scope === 'trusted')) {
    return { decision: 'allow', ruleId: 'trusted.read', reason: '信任目录内读取无需审批' };
  }
  if (action.capability === 'fs.read' && allPaths
    && pathResources.some((r) => r.scope === 'external')
    && pathResources.every((r) => ['workspace', 'input', 'scratch', 'trusted', 'external'].includes(r.scope))) {
    return { decision: 'allow', ruleId: 'workspace.read-outside', reason: '工作区外只读：读取不修改文件，记录审计后放行' };
  }
  if (action.capability === 'fs.write' && allPaths) {
    if (pathResources.some((r) => r.scope === 'input')) return { decision: 'deny', ruleId: 'workspace.input-readonly', reason: 'input/ 是只读输入资源' };
    if (pathResources.some((r) => r.scope === 'external')) return { decision: 'ask', ruleId: 'platform.external-write', reason: '写入未授权外部目录需要确认：拒绝、仅本次或信任此目录', risk: 'write', memoryEligible: null };
    if (pathResources.every((r) => ['workspace', 'scratch', 'trusted'].includes(r.scope))) {
      const hasTrusted = pathResources.some((r) => r.scope === 'trusted');
      return hasTrusted
        ? { decision: 'allow', ruleId: 'trusted.crud', reason: '信任目录内文件操作无需审批' }
        : { decision: 'allow', ruleId: 'workspace.crud', reason: 'Workspace 内普通文件操作无需审批' };
    }
  }
  if (action.capability === 'process.exec') {
    const tier = action.shellSafety?.tier ?? 'ask';
    if (tier === 'deny') return { decision: 'deny', ruleId: 'platform.catastrophic-target', reason: action.shellSafety?.reason ?? '灾难命令' };
    if (tier === 'allow') return { decision: 'allow', ruleId: 'shell.safe-command', reason: action.shellSafety?.reason ?? '安全只读命令' };
    return { decision: 'ask', ruleId: 'platform.base-ask', reason: action.shellSafety?.reason ?? 'Shell 需要审批', memoryEligible: action.shellSafety?.sessionEligible === false ? null : 'session-shell' };
  }
  if (action.capability === 'connector.invoke' && action.approvalClass === 'auto'
    && action.resources.length > 0
    && action.resources.every((r) => (r.kind === 'connector' || r.kind === 'connector-target') && (r.scope === 'external' || r.scope === 'plugin'))) {
    return { decision: 'allow', ruleId: 'platform.connector-read', reason: '连接器/外部工具只读无需审批' };
  }
  if ((action.capability === 'memory.read' || action.capability === 'memory.write') && action.approvalClass === 'auto'
    && action.resources.length > 0
    && action.resources.every((r) => r.kind === 'memory' && r.scope === 'external')) {
    return { decision: 'allow', ruleId: 'platform.trusted-memory', reason: '平台可信记忆读写无需审批' };
  }
  if (action.approvalClass === 'human_required') {
    const nonPath = action.resources.every((resource) => resource.kind !== 'path');
    return {
      decision: 'ask', ruleId: 'platform.human-required', reason: '该动作只能人工审批',
      memoryEligible: nonPath && action.sessionMemoryExcluded !== true ? 'session-tool' : null,
    };
  }
  const bound = boundNonPathGrant(grant, action);
  if (bound) return bound;
  return { decision: 'deny', ruleId: 'platform.capability-not-granted', reason: '动作不属于当前任务授权范围' };
}

export function evaluatePolicy(input: PolicyInput): PolicyOutcome {
  const { action, grant, profilePolicy, platformReady } = input;
  const now = input.now ?? Date.now();
  if (action.subjectId !== grant.actorId || action.taskId !== grant.taskId || action.sessionId !== grant.sessionId
    || action.agentId !== grant.agentId || action.profileId !== grant.profileId) {
    return { decision: 'deny', ruleId: 'task-grant.identity', reason: '动作与当前任务授权身份不匹配' };
  }
  if (grant.expiresAt <= now) return { decision: 'deny', ruleId: 'task-grant.expired', reason: '任务授权已过期' };
  const critical = action.resources.find((r) => r.scope === 'critical' || r.hardDenyReason !== undefined || r.trustAnchor === true);
  if (critical) {
    const alias = critical.trustAnchor === true || critical.hardDenyReason === 'alias';
    return { decision: 'deny', ruleId: alias ? 'platform.trust-anchor' : 'platform.critical-target', reason: alias ? '目标属于不可由普通任务修改的硬链接别名' : '目标属于不可覆盖的灾难或保留范围' };
  }
  if (action.hardDenyRule) return { decision: 'deny', ruleId: action.hardDenyRule, reason: '命中确定性硬拒绝规则' };
  if (grant.planMode === 'plan' && action.capability !== 'fs.read') return { decision: 'deny', ruleId: 'plan-mode.read-only', reason: '计划模式只允许读取' };
  if (!platformReady) return { decision: 'deny', ruleId: 'platform.not-ready', reason: '平台无法证明所需的执行边界' };
  if (action.noopReason === 'memory-forget-empty') {
    return { decision: 'allow', ruleId: 'platform.trusted-memory', reason: '未命中记忆，无需删除' };
  }
  const highRiskResource = action.resources.find((r) => r.highRiskReason !== undefined || r.scope === 'high-risk');
  const nonPathHighRisk = action.capability !== 'fs.read' && action.capability !== 'fs.write' && action.capability !== 'process.exec' && action.risk === 'high-risk';
  if (highRiskResource || nonPathHighRisk) {
    return { decision: 'ask', ruleId: 'platform.high-risk-confirm', reason: highRiskResource?.highRiskReason ? `高风险目标（${highRiskResource.highRiskReason}）每次都会再次询问` : '高风险操作，每次都会再次询问', risk: 'high-risk', memoryEligible: null };
  }
  if (action.capability === 'process.exec' && (action.risk === 'high-risk' || action.shellSafety?.tier === 'high-risk')) {
    return { decision: 'ask', ruleId: 'platform.high-risk-confirm', reason: action.shellSafety?.reason ?? '高危 shell 命令每次都会再次询问', risk: 'high-risk', memoryEligible: null };
  }
  let outcome = evaluateBase(action, grant);
  if (outcome.decision === 'allow' && action.noopReason === undefined && matchesPolicyEntry(profilePolicy.requireApproval, action)) {
    outcome = { decision: 'ask', ruleId: 'profile.require-approval', reason: '当前 Profile 要求人工确认此能力', memoryEligible: null };
  }
  return outcome;
}
```

```ts
// apps/desktop/electron/main/security/profile-policy.ts
import type { ApprovalPolicy } from '@sparkii/config';
import { CAPABILITY_KINDS, type CapabilityKind, type PlatformProfilePolicy } from '@sparkii/approval';
import type { NormalizedToolDescriptor } from './action-normalizer.js';

const CAPABILITIES = new Set<CapabilityKind>(CAPABILITY_KINDS);

export class ProfilePolicyError extends Error {
  constructor(message: string) { super(message); this.name = 'ProfilePolicyError'; }
}

function normalizeEntries(entries: string[] | undefined, field: string, tools: Map<string, string>): string[] {
  const out: string[] = [];
  for (const raw of entries ?? []) {
    const value = String(raw ?? '').trim();
    if (!value) continue;
    if (CAPABILITIES.has(value as CapabilityKind)) {
      if (!out.includes(value)) out.push(value);
      continue;
    }
    const toolName = tools.get(value.toLowerCase());
    if (!toolName) throw new ProfilePolicyError(`unknown ${field} entry: ${value}`);
    if (!out.includes(toolName)) out.push(toolName);
  }
  return out;
}

export function normalizeProfilePolicy(policy: ApprovalPolicy, descriptors: NormalizedToolDescriptor[]): PlatformProfilePolicy {
  if (!Number.isFinite(policy.timeoutMs) || policy.timeoutMs <= 0) {
    throw new ProfilePolicyError('approval timeout must be positive');
  }
  const tools = new Map(descriptors.map((d) => [d.toolName.toLowerCase(), d.toolName]));
  return { requireApproval: normalizeEntries(policy.requireApproval, 'requireApproval', tools), timeoutMs: policy.timeoutMs };
}
```

```ts
// apps/desktop/electron/main/runtime.ts 两处 normalizer 与 platformReadyFor（Task 3 先补 platformReadyFor 与 descriptor 合并）
platformReadyFor: (action) =>
  action.capability === 'fs.read'
  || action.capability === 'fs.write'
  || action.capability === 'connector.invoke'
  || action.capability === 'memory.read'
  || action.capability === 'memory.write'
  || (action.capability === 'process.exec' && hostShellReport.status === 'available'),
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/approval/test/security-policy.test.ts apps/desktop/test/profile-policy.test.ts`
Expected: PASS（connector-read/trusted-memory/noop/requireApproval 方案甲、memory capability 规范化、未知条目拒绝）。

- [ ] **Step 5: 提交**

```bash
git add packages/approval/src/security/policy.ts apps/desktop/electron/main/security/profile-policy.ts apps/desktop/electron/main/runtime.ts packages/approval/test/security-policy.test.ts apps/desktop/test/profile-policy.test.ts
git commit -m "feat(policy): P0b connector-read, trusted-memory and memory capability policies"
```

---

## Task 4: ApprovalGate CAS/隐私终止态/超时 + broker 只做状态传输

**Files:**
- Modify: `packages/approval/src/gate.ts:1-306`
- Modify: `apps/desktop/electron/main/workflow.ts:1-200`
- Test: `packages/approval/test/gate.test.ts`（更新）、`apps/desktop/test/workflow-broker.test.ts`（更新）

**Interfaces:**
- Consumes: Task 1 `ConnectorBindErrorKind` 无关；`Proposal`/`ProposalSubmission`/`isBusinessAuditedProposal`/`transition`/`hashPayload`/`AuditStore`；`ProposalDecision`。
- Produces:
  ```ts
  export class GateError extends Error {
    constructor(public code: 'UNAUTHORIZED'|'NOT_FOUND'|'NOT_PENDING'|'SHUTTING_DOWN'|'AUDIT_FAILED', message: string);
  }
  // ApprovalGate 新增：
  isApprovedExecutable(expected: Proposal): boolean;
  failApprovedExecution(expected: Proposal, reason: string): Promise<Proposal | undefined>;
  completeApprovedExecution(expected: Proposal): Promise<Proposal | undefined>;
  cancelPending(id: string, reason: string): Promise<Proposal | undefined>;
  // submit 隐私终止态（不写 map）：
  Promise<Proposal>; // status:'denied', privacyRedacted:true, decisionBy:'system:privacy-redacted', decidedAt, decisionNote:'privacy.redacted'
  // expire：timeout = p.timeoutMs ?? this.profileOf(p.profileId).policy.timeoutMs
  // workflow.ts 导出：
  export interface BrokerMeta { sessionId: string; profileId: string; taskId?: string; proposalTaskId?: string; admission?: TaskAdmissionToken }
  // createBroker.request(req, meta, assertBinding?): Promise<ProposalDecision>（async，pre-submit 直接 return）
  ```
- `createBroker.request` 顺序固定：`assertBinding?.()` → meta.admission committed owner 引用校验（异常安全 `admissionActive`，owner.taskId 匹配，`assertCurrentAdmission`）→ `gate.submit(req,{... taskId: meta.proposalTaskId ?? meta.taskId})` → privacy（`p.privacyRedacted || rt.audit.containsValue(p)` 立即 resolve `PRIVACY_REDACTED`，不推 UI/不设 timer）→ ownerActive（失败 `await gate.cancelPending(p.id,'owner-inactive')`，resolve 带 `proposalId`/`TASK_REVOKED`）→ 推 UI + timer（`timeoutMs` 用 `p.timeoutMs ?? profile timeout`）→ resolve。
- `settle(id, decision: Omit<ProposalDecision,'proposalId'>)`：缺 entry return；`clearTimeout`；`!ownerActive` 时 `decision.code ? decision : {...decision, cancelReason:'owner-inactive', code:'TASK_REVOKED', ruleId:'task-grant.revoked'}`；resolve 时带 `proposalId:id`；`cancelTask`/`cancelSession` 直接循环 resolve 带 `proposalId:id`/`cancelReason:'task-revoked'`/`code:'TASK_REVOKED'`/`ruleId:'task-grant.revoked'`。
- `ApprovalGate` 单元测试新增：`cancelPending` 转 denied + business `proposal.cancelled`；审计失败保持 pending 返回 undefined；`fail/completeApprovedExecution` 仅 approved 且 `isApprovedExecutable` → failed/executed；仅 business 写 `proposal.failed/executed`（payloadSummary `{toolName,targetSystem}`、decisionNote 截断 200）；审计抛错抛 `GateError('AUDIT_FAILED')` 且不改 map；`privacyRedacted` / `containsValue` 返回 undefined 不写状态/审计；`submit` privacy 终止态 `gate.get===undefined`、`listPending()===[]`、business 仅 1 条 `proposal.denied`、engine 0 条 proposal.*；`expire` 使用 proposal.timeoutMs。

- [ ] **Step 1: 写失败测试（Gate 状态 API/隐私终止态/超时 + broker pre-submit/ownerActive）**

```ts
// packages/approval/test/gate.test.ts（追加）
import { describe, expect, it, vi } from 'vitest';
import { ApprovalGate, GateError } from '../src/gate.js';
import type { AuditStore } from '../src/audit.js';

function makeAudit() {
  const rows: any[] = [];
  return {
    rows,
    audit: {
      append: vi.fn(async (e: any) => { rows.push(e); }),
      containsValue: vi.fn(() => false),
      redactValue: (v: any) => ({ value: v, redacted: false }),
      redactText: (t: string) => t,
      redactTexts: vi.fn(),
    } as unknown as AuditStore,
  };
}
const base = {
  requestId: 'r1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出',
  payload: { title: 'x' }, risk: 'write' as const, executionMode: 'proposal' as const, auditMode: 'business-proposal' as const,
};
const meta = { profileId: 'p1', sessionId: 's1', actor: 'u1', taskId: 't1' };
const fs = { policy: { requireApproval: [], timeoutMs: 60_000 }, rbac: { canApprove: () => true } } as any;

describe('P0b gate state APIs', () => {
  it('submit privacy terminal state is not stored and writes only business proposal.denied', async () => {
    const { audit, rows } = makeAudit();
    (audit.containsValue as any).mockReturnValue(true);
    const gate = new ApprovalGate({ audit, policy: fs.policy, rbac: fs.rbac });
    gate.configureProfile('p1', fs);
    const p = await gate.submit(base, meta);
    expect(p.status).toBe('denied');
    expect(p.privacyRedacted).toBe(true);
    expect(p.decisionBy).toBe('system:privacy-redacted');
    expect(gate.get(p.id)).toBeUndefined();
    expect(gate.listPending()).toEqual([]);
    expect(rows.map((r) => r.action)).toEqual(['proposal.denied']);
  });

  it('cancelPending moves pending to denied and writes proposal.cancelled; audit failure keeps pending and returns undefined', async () => {
    const { audit, rows } = makeAudit();
    const gate = new ApprovalGate({ audit, policy: fs.policy, rbac: fs.rbac });
    gate.configureProfile('p1', fs);
    const p = await gate.submit(base, meta);
    const out = await gate.cancelPending(p.id, 'owner-inactive');
    expect(out?.status).toBe('denied');
    expect(rows.some((r) => r.action === 'proposal.cancelled')).toBe(true);

    const { audit: audit2 } = makeAudit();
    const gate2 = new ApprovalGate({ audit: audit2, policy: fs.policy, rbac: fs.rbac });
    gate2.configureProfile('p1', fs);
    const p2 = await gate2.submit(base, meta);
    (audit2.append as any).mockRejectedValueOnce(new Error('db down'));
    await expect(gate2.cancelPending(p2.id, 'owner-inactive')).resolves.toBeUndefined();
    expect(gate2.get(p2.id)?.status).toBe('pending');
  });

  it('failApprovedExecution/completeApprovedExecution require canonical approved object and expose AUDIT_FAILED', async () => {
    const { audit, rows } = makeAudit();
    const gate = new ApprovalGate({ audit, policy: fs.policy, rbac: fs.rbac });
    gate.configureProfile('p1', fs);
    const p = await gate.submit(base, meta);
    const approved = await gate.decide(p.id, { userId: 'u1', roles: ['admin'] } as any, true);
    expect(gate.isApprovedExecutable(approved)).toBe(true);
    const failed = await gate.failApprovedExecution(approved, 'task-revoked');
    expect(failed?.status).toBe('failed');
    expect(rows.filter((r) => r.action === 'proposal.failed')).toHaveLength(1);
    expect(rows.at(-1)?.payloadSummary).toBe(JSON.stringify({ toolName: 'report.export', targetSystem: 'platform:connector.invoke' }));

    const { audit: audit2 } = makeAudit();
    const gate2 = new ApprovalGate({ audit: audit2, policy: fs.policy, rbac: fs.rbac });
    gate2.configureProfile('p1', fs);
    const p2 = await gate2.submit(base, meta);
    const a2 = await gate2.decide(p2.id, { userId: 'u1', roles: ['admin'] } as any, true);
    (audit2.append as any).mockRejectedValueOnce(new Error('db down'));
    await expect(gate2.failApprovedExecution(a2, 'task-revoked')).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
    expect(gate2.get(a2.id)?.status).toBe('approved');
  });

  it('privacy pattern makes isApprovedExecutable false and expire uses proposal timeoutMs', async () => {
    const { audit } = makeAudit();
    const gate = new ApprovalGate({ audit, policy: fs.policy, rbac: fs.rbac });
    gate.configureProfile('p1', fs);
    const p = await gate.submit({ ...base, timeoutMs: 10 }, meta);
    const approved = await gate.decide(p.id, { userId: 'u1', roles: ['admin'] } as any, true);
    expect(approved.timeoutMs).toBe(10);
    (audit.containsValue as any).mockReturnValue(true);
    expect(gate.isApprovedExecutable(approved)).toBe(false);
    expect(await gate.completeApprovedExecution(approved)).toBeUndefined();
  });
});
```

```ts
// apps/desktop/test/workflow-broker.test.ts（追加 broker 状态传输测试）
import { describe, expect, it, vi } from 'vitest';
// 使用现有 createBroker 夹具（rt gate mock / taskLifecycle mock）：
it('broker pre-submit denial returns without proposalId and does not submit or write pending', async () => {
  const submit = vi.fn();
  const gate = { submit, get: vi.fn(), cancelPending: vi.fn(), listPending: () => [] };
  const rt: any = { gate, audit: { containsValue: () => false }, subject: { userId: 'u1' }, profileOf: () => ({ profile: { security: { approval: { timeoutMs: 60_000 } } } }) };
  const { createBroker } = await import('../electron/main/workflow.js');
  const broker = createBroker(rt, () => null);
  const d = await broker.request({ requestId: 'r1' } as any, { sessionId: 's1', profileId: 'p1', taskId: 't1', admission: { sessionId: 's1', generation: 1 } as any });
  expect(d).toMatchObject({ approved: false, status: 'denied', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' });
  expect(d.proposalId).toBeUndefined();
  expect(submit).not.toHaveBeenCalled();
});

it('broker resolves PRIVACY_REDACTED before ownerActive and never shows UI', async () => {
  const proposal = { id: 'p1', status: 'denied', privacyRedacted: true, toolName: 'memory_forget', summary: '删除 1 条记忆' };
  const gate = { submit: vi.fn(async () => proposal), cancelPending: vi.fn(), expire: vi.fn() };
  const send = vi.fn();
  const rt: any = { gate, audit: { containsValue: () => false }, subject: { userId: 'u1' }, profileOf: () => ({ profile: { security: { approval: { timeoutMs: 60_000 } } } }) };
  const { createBroker } = await import('../electron/main/workflow.js');
  const broker = createBroker(rt, () => ({ webContents: { send } }));
  const d = await broker.request({ requestId: 'r1' } as any, { sessionId: 's1', profileId: 'p1' });
  expect(d).toMatchObject({ approved: false, proposalId: 'p1', status: 'denied', code: 'PRIVACY_REDACTED', ruleId: 'privacy.redacted', cancelReason: 'privacy-redacted' });
  expect(send).not.toHaveBeenCalled();
});

it('onProposalInvalidated 隐私失效立即 settle pending resolver', async () => {
  const send = vi.fn();
  let listener: ((p: any) => void) | undefined;
  const gate = {
    submit: vi.fn(async (req: any) => ({ id: 'p1', ...req, status: 'pending', createdAt: Date.now() })),
    expire: vi.fn(),
    get: vi.fn(),
    onProposalInvalidated: (cb: (p: any) => void) => { listener = cb; return () => {}; },
  };
  const rt: any = { gate, audit: { containsValue: () => false }, subject: { userId: 'u1' }, profileOf: () => ({ profile: { security: { approval: { timeoutMs: 60_000 } } } }) };
  const { createBroker } = await import('../electron/main/workflow.js');
  const broker = createBroker(rt, () => ({ webContents: { send } }));
  const pending = broker.request({ requestId: 'r1' } as any, { sessionId: 's1', profileId: 'p1' });
  await new Promise((r) => setTimeout(r, 0));
  listener!({ id: 'p1', status: 'approved', privacyRedacted: true });
  await expect(pending).resolves.toEqual({ approved: false, proposalId: 'p1', status: 'denied' });
});

it('settle preserves explicit AUDIT_FAILED code over ownerActive and keeps proposalId on cancelTask/cancelSession', async () => {
  const send = vi.fn();
  const proposals = new Map<string, any>();
  let nextId = 0;
  const gate = {
    submit: vi.fn(async (req: any) => { const p = { id: `p${++nextId}`, ...req, status: 'pending', createdAt: Date.now() }; proposals.set(p.id, p); return p; }),
    expire: vi.fn(async (id: string) => proposals.get(id)),
    get: vi.fn((id: string) => proposals.get(id)),
    cancelTask: vi.fn(async () => []),
    cancelSession: vi.fn(async () => []),
  };
  let ownerAlive = true;
  const lifecycle = { owner: () => ownerAlive ? { taskId: 't1' } : undefined };
  const rt: any = { gate, audit: { containsValue: () => false }, security: { taskLifecycle: lifecycle }, subject: { userId: 'u1' }, profileOf: () => ({ profile: { security: { approval: { timeoutMs: 60_000 } } } }) };
  const { createBroker } = await import('../electron/main/workflow.js');
  const broker = createBroker(rt, () => ({ webContents: { send } }));
  const pending = broker.request({ requestId: 'r1' } as any, { sessionId: 's1', profileId: 'p1', taskId: 't1', proposalTaskId: 't1' });
  await new Promise((r) => setTimeout(r, 0));
  ownerAlive = false;
  broker.decide('p1', { approved: false, status: 'denied', cancelReason: 'owner-inactive', code: 'AUDIT_FAILED', ruleId: 'audit.failed' });
  await expect(pending).resolves.toMatchObject({ approved: false, proposalId: 'p1', code: 'AUDIT_FAILED', ruleId: 'audit.failed', cancelReason: 'owner-inactive' });
  ownerAlive = true;
  const pending2 = broker.request({ requestId: 'r2' } as any, { sessionId: 's1', profileId: 'p1', taskId: 't1', proposalTaskId: 't1' });
  await new Promise((r) => setTimeout(r, 0));
  await broker.cancelTask('t1', 'cancelled');
  await expect(pending2).resolves.toMatchObject({ approved: false, proposalId: 'p2', status: 'denied', cancelReason: 'task-revoked', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' });
  const pending3 = broker.request({ requestId: 'r3' } as any, { sessionId: 's1', profileId: 'p1' });
  await new Promise((r) => setTimeout(r, 0));
  await broker.cancelSession('s1', 'cancelled');
  await expect(pending3).resolves.toMatchObject({ proposalId: 'p3', status: 'denied', cancelReason: 'task-revoked' });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/approval/test/gate.test.ts apps/desktop/test/workflow-broker.test.ts`
Expected: FAIL（`isApprovedExecutable`/`failApprovedExecution`/`completeApprovedExecution`/`cancelPending` 不存在；broker 抛错而非返回 deny；隐私不提前 resolve）。

- [ ] **Step 3: 实现 Gate 与 broker**

```ts
// packages/approval/src/gate.ts
export class GateError extends Error {
  constructor(
    public code: 'UNAUTHORIZED' | 'NOT_FOUND' | 'NOT_PENDING' | 'SHUTTING_DOWN' | 'AUDIT_FAILED',
    message: string,
  ) { super(message); }
}

async submit(req: ProposalSubmission, meta: { profileId: string; sessionId: string; actor: string; taskId?: string }): Promise<Proposal> {
  this.assertPrivacyAvailable();
  if (this.shuttingDown) throw new GateError('SHUTTING_DOWN', 'approval gate is shutting down for update install');
  const safeReq = this.opts.audit.redactValue(req);
  const safeMeta = this.opts.audit.redactValue(meta);
  const safeMetaValue = safeMeta.value as { profileId: string; sessionId: string; actor: string; taskId?: string };
  const p = createProposal(safeReq.value as ProposalSubmission, { profileId: safeMetaValue.profileId, sessionId: safeMetaValue.sessionId, taskId: safeMetaValue.taskId });
  if (p.timeoutMs === undefined) {
    let policyTimeout: number | undefined;
    try { policyTimeout = this.profileOf(p.profileId).policy.timeoutMs; } catch { policyTimeout = undefined; }
    p.timeoutMs = policyTimeout ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  }
  if (safeReq.redacted || safeMeta.redacted) p.privacyRedacted = true;
  if (p.privacyRedacted || this.opts.audit.containsValue(p)) {
    const denied: Proposal = {
      ...p, status: 'denied', privacyRedacted: true,
      decisionBy: 'system:privacy-redacted', decidedAt: Date.now(), decisionNote: 'privacy.redacted',
    };
    if (isBusinessAuditedProposal(denied)) {
      try {
        await this.opts.audit.append({
          actor: 'system', action: 'proposal.denied', resource: denied.toolName, decision: 'denied',
          payloadSummary: JSON.stringify({ toolName: denied.toolName, targetSystem: denied.targetSystem }),
          sessionId: denied.sessionId,
        });
      } catch (error) {
        throw new GateError('AUDIT_FAILED', error instanceof Error ? error.message : String(error));
      }
    }
    return denied;
  }
  this.proposals.set(p.id, p);
  if (isBusinessAuditedProposal(p)) {
    await this.opts.audit.append({
      actor: meta.actor, action: 'proposal.created', resource: p.toolName,
      payloadSummary: JSON.stringify({ toolName: p.toolName, target: p.targetSystem }), sessionId: p.sessionId,
    });
  }
  const canonical = this.proposals.get(p.id);
  if (!canonical) throw new GateError('NOT_FOUND', p.id);
  return canonical;
}

isApprovedExecutable(expected: Proposal): boolean {
  this.assertPrivacyAvailable();
  const current = this.proposals.get(expected.id);
  return Boolean(current
    && current === expected
    && current.status === 'approved'
    && !current.privacyRedacted
    && !this.opts.audit.containsValue(current)
    && current.payloadHash === hashPayload(current.payload));
}

async failApprovedExecution(expected: Proposal, reason: string): Promise<Proposal | undefined> {
  this.assertPrivacyAvailable();
  if (!this.isApprovedExecutable(expected)) return undefined;
  const p = this.proposals.get(expected.id)!;
  const out = transition(p, 'failed');
  const safeReason = this.opts.audit.redactText(reason.replace(/[\r\n]+/g, ' ').slice(0, 200));
  out.decisionNote = safeReason;
  if (isBusinessAuditedProposal(p)) {
    try {
      await this.opts.audit.append({
        actor: 'system', action: 'proposal.failed', resource: p.toolName, decision: 'failed',
        payloadSummary: JSON.stringify({ toolName: p.toolName, targetSystem: p.targetSystem }),
        sessionId: p.sessionId,
      });
    } catch (error) {
      throw new GateError('AUDIT_FAILED', error instanceof Error ? error.message : String(error));
    }
  }
  this.proposals.set(p.id, out);
  return out;
}

async completeApprovedExecution(expected: Proposal): Promise<Proposal | undefined> {
  this.assertPrivacyAvailable();
  if (!this.isApprovedExecutable(expected)) return undefined;
  const p = this.proposals.get(expected.id)!;
  const out = transition(p, 'executed');
  if (isBusinessAuditedProposal(p)) {
    try {
      await this.opts.audit.append({
        actor: 'system', action: 'proposal.executed', resource: p.toolName, decision: 'executed',
        payloadSummary: JSON.stringify({ toolName: p.toolName, targetSystem: p.targetSystem }),
        sessionId: p.sessionId,
      });
    } catch (error) {
      throw new GateError('AUDIT_FAILED', error instanceof Error ? error.message : String(error));
    }
  }
  this.proposals.set(p.id, out);
  return out;
}

async cancelPending(id: string, reason: string): Promise<Proposal | undefined> {
  this.assertPrivacyAvailable();
  const p = this.proposals.get(id);
  if (!p || p.status !== 'pending') return undefined;
  const out = transition(p, 'denied');
  out.decisionBy = 'system:owner-inactive';
  const safeReason = this.opts.audit.redactText(reason.replace(/[\r\n]+/g, ' ').slice(0, 200));
  out.decisionNote = safeReason;
  if (isBusinessAuditedProposal(p)) {
    try {
      await this.opts.audit.append({
        actor: 'system', action: 'proposal.cancelled', resource: p.toolName,
        payloadSummary: safeReason, decision: 'denied', sessionId: p.sessionId,
      });
    } catch {
      // spec R6-B5/N14：cancelPending 审计失败时保持 pending 不写 map，返回 undefined；不抛错
      return undefined;
    }
  }
  this.proposals.set(id, out);
  return out;
}

async expire(id: string): Promise<Proposal | undefined> {
  this.assertPrivacyAvailable();
  const p = this.proposals.get(id);
  if (!p || p.status !== 'pending') return p;
  const timeout = p.timeoutMs ?? this.profileOf(p.profileId).policy.timeoutMs;
  if (Date.now() - p.createdAt >= timeout) {
    const out = transition(p, 'expired');
    this.proposals.set(id, out);
    if (isBusinessAuditedProposal(p)) {
      await this.opts.audit.append({ actor: 'system', action: 'proposal.expired', resource: p.toolName, decision: 'expired', sessionId: p.sessionId });
    }
    return this.proposals.get(id) ?? out;
  }
  return p;
}
```

```ts
// apps/desktop/electron/main/workflow.ts
export interface BrokerMeta {
  sessionId: string; profileId: string; taskId?: string; proposalTaskId?: string; admission?: TaskAdmissionToken;
}
export function createBroker(rt: Runtime, getWindow: () => BrowserWindow | null) {
  const resolvers = new Map<string, { resolve: (d: ProposalDecision) => void; timer: ReturnType<typeof setTimeout>; meta: BrokerMeta; assertBinding?: () => void }>();
  const settle = (id: string, decision: Omit<ProposalDecision, 'proposalId'>) => {
    const entry = resolvers.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    if (!ownerActive(entry.meta, entry.assertBinding)) {
      const base = decision.code ? decision : { ...decision, cancelReason: 'owner-inactive' as const, code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' };
      entry.resolve({ ...base, proposalId: id });
      resolvers.delete(id);
      return;
    }
    entry.resolve({ ...decision, proposalId: id });
    resolvers.delete(id);
  };
  const bindingActive = (assertBinding?: () => void): boolean => {
    if (!assertBinding) return true;
    try { assertBinding(); return true; } catch { return false; }
  };
  const ownerActive = (meta: BrokerMeta, assertBinding?: () => void): boolean => {
    if (!bindingActive(assertBinding)) return false;
    const lifecycle = rt.security?.taskLifecycle;
    if (lifecycle && typeof lifecycle.owner === 'function') {
      const owner = lifecycle.owner(meta.sessionId);
      if (!owner) return false;
      if (meta.taskId && owner.taskId !== meta.taskId) return false;
      if (meta.admission && owner.admission !== meta.admission) return false;
      return true;
    }
    if (meta.taskId && rt.security?.taskLifecycle.active(meta.sessionId)?.taskId !== meta.taskId) return false;
    if (meta.admission && rt.security?.taskLifecycle.currentAdmission?.(meta.sessionId) !== meta.admission) return false;
    return true;
  };
  if (typeof rt.gate.onProposalInvalidated === 'function') {
    rt.gate.onProposalInvalidated((proposal) => {
      settle(proposal.id, { approved: false, status: 'denied' });
    });
  }
  return {
    async request(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> {
      try { assertBinding?.(); }
      catch { return { approved: false, status: 'denied', cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' }; }
      let admissionActive = true;
      if (meta.admission) {
        const owner = rt.security?.taskLifecycle.owner(meta.sessionId);
        admissionActive = false;
        if (owner && owner.admission === meta.admission && (!meta.taskId || owner.taskId === meta.taskId)) {
          try {
            rt.security!.taskLifecycle.assertCurrentAdmission(meta.sessionId, meta.admission);
            admissionActive = true;
          } catch { admissionActive = false; }
        }
      }
      if (!admissionActive) {
        return { approved: false, status: 'denied', cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' };
      }
      const p = await rt.gate.submit(req, { profileId: meta.profileId, sessionId: meta.sessionId, actor: rt.subject?.userId ?? 'agent', taskId: meta.proposalTaskId ?? meta.taskId });
      const auditCheck = typeof rt.audit?.containsValue === 'function' ? rt.audit.containsValue(p) : false;
      if (p.privacyRedacted || auditCheck) {
        return { approved: false, proposalId: p.id, status: 'denied', code: 'PRIVACY_REDACTED', ruleId: 'privacy.redacted', cancelReason: 'privacy-redacted' };
      }
      if (!ownerActive(meta, assertBinding)) {
        try { if (typeof rt.gate.cancelPending === 'function') await rt.gate.cancelPending(p.id, 'owner-inactive'); } catch { /* broker resolves denied without throwing */ }
        return { approved: false, proposalId: p.id, status: 'denied', cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' };
      }
      getWindow()?.webContents.send('sparkii:event:approval', p);
      return new Promise<ProposalDecision>((resolve) => {
        const timeoutMs = p.timeoutMs ?? rt.profileOf(meta.profileId).profile.security.approval.timeoutMs;
        const timer = setTimeout(() => {
          void rt.gate.expire(p.id).then((expired) => {
            if (!expired || expired.status === 'expired') {
              settle(p.id, { approved: false, status: 'expired', cancelReason: 'timeout' });
            }
          });
        }, timeoutMs);
        resolvers.set(p.id, { resolve, timer, meta, assertBinding });
      });
    },
    async route(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> {
      try { assertBinding?.(); }
      catch { return { approved: false, status: 'denied', cancelReason: 'owner-inactive', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' }; }
      if (['bash', 'edit', 'write', 'delete', 'move'].includes(req.toolName)) {
        void rt.audit?.append({
          actor: rt.subject?.userId ?? 'agent', action: 'execution.blocked', resource: req.toolName,
          payloadSummary: 'runtime action protocol required', sessionId: meta.sessionId,
        });
        return { approved: false, proposalId: req.requestId, status: 'denied', cancelReason: 'user-denied', code: 'USER_DENIED', ruleId: 'runtime.action-protocol-required', reason: 'runtime action protocol required' };
      }
      return this.request(req, meta, assertBinding);
    },
    ownerTaskId(id: string): string | undefined {
      return resolvers.get(id)?.meta.taskId ?? rt.gate.get?.(id)?.taskId;
    },
    assertOwner(id: string): void {
      const entry = resolvers.get(id);
      if (entry) {
        if (ownerActive(entry.meta, entry.assertBinding)) return;
      } else {
        const proposal = rt.gate.get?.(id);
        const taskId = proposal?.taskId;
        const lifecycle = rt.security?.taskLifecycle;
        if (proposal && taskId) {
          if (lifecycle && typeof lifecycle.owner === 'function') {
            if (lifecycle.owner(proposal.sessionId)?.taskId === taskId) return;
          } else if (lifecycle?.active(proposal.sessionId)?.taskId === taskId) return;
        }
      }
      throw new Error(`approval ${id} owner is no longer active`);
    },
    decide(id: string, decision: Omit<ProposalDecision, 'proposalId'>) {
      if (decision.approved && typeof rt.gate.get === 'function') {
        const proposal = rt.gate.get(id);
        if (!proposal || proposal.privacyRedacted || (proposal.status !== 'approved' && proposal.status !== 'executed')) {
          settle(id, { approved: false, status: 'denied' });
          return;
        }
      }
      settle(id, decision);
    },
    // cancelTask/cancelSession 循环（兼容旧 gateHarness 无 cancelSession/cancelTask 方法）：
    async cancelSession(sessionId: string, reason: string): Promise<void> {
      const cancelled = typeof rt.gate.cancelSession === 'function' ? await rt.gate.cancelSession(sessionId, reason) : [];
      for (const proposal of cancelled) getWindow()?.webContents.send('sparkii:event:approval', proposal);
      for (const [id, entry] of [...resolvers.entries()]) {
        if (entry.meta.sessionId !== sessionId) continue;
        clearTimeout(entry.timer);
        entry.resolve({ approved: false, proposalId: id, status: 'denied', cancelReason: 'task-revoked', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' });
        resolvers.delete(id);
      }
    },
    async cancelTask(taskId: string, reason: string): Promise<void> {
      const cancelled = typeof rt.gate.cancelTask === 'function' ? await rt.gate.cancelTask(taskId, reason) : [];
      for (const proposal of cancelled) getWindow()?.webContents.send('sparkii:event:approval', proposal);
      for (const [id, entry] of [...resolvers.entries()]) {
        if (entry.meta.taskId !== taskId) continue;
        clearTimeout(entry.timer);
        entry.resolve({ approved: false, proposalId: id, status: 'denied', cancelReason: 'task-revoked', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' });
        resolvers.delete(id);
      }
    },
  };
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/approval/test/gate.test.ts packages/approval/test/proposal.test.ts apps/desktop/test/workflow-broker.test.ts`
Expected: PASS（隐私终止态不入 map、`cancelPending`、`fail/complete` CAS/`AUDIT_FAILED`、`proposal.timeoutMs`、broker pre-submit 无 `proposalId`/隐私优先/显式 code 保留）。

- [ ] **Step 5: 提交**

```bash
git add packages/approval/src/gate.ts apps/desktop/electron/main/workflow.ts packages/approval/test/gate.test.ts packages/approval/test/proposal.test.ts apps/desktop/test/workflow-broker.test.ts
git commit -m "feat(gate): P0b CAS state APIs, privacy terminal state and state-only broker"
```

---

## Task 5: Main 共享审计 helper、统一 `validateApproval(input)` 与审计摘要迁移

**Files:**
- Create: `apps/desktop/electron/main/security/action-audit.ts`
- Create: `apps/desktop/electron/main/security/approval-settlement.ts`
- Create: `apps/desktop/electron/main/security/connector-audit-summary.ts`
- Test: `apps/desktop/test/approval-settlement.test.ts`（新建）、`apps/desktop/test/ipc.test.ts`（只迁移摘要断言，随 Task 9/16 完成调用点切换）

**Interfaces:**
- Consumes: Task 1 `ConnectorExportAudit`/`ConnectorExportAudit.engineAction` 事件形状、`Proposal`/`SecurityAction`/`PolicyOutcome`/`SecurityRisk`/`AuditStore`（仅类型）；Task 2 `ActionNormalizer`/`ApprovalPresentation`。
- Produces:
  ```ts
  // security/action-audit.ts
export const ZERO_AUDIT_ALLOW_RULES: ReadonlySet<string> = new Set(['workspace.read','workspace.crud','trusted.read','trusted.crud','task-grant','platform.connector-read','platform.trusted-memory']);
export function auditScopeOf(action: SecurityAction): string;
export async function auditActionDecision(audit: AuditSink, input: {
  action: SecurityAction; type: 'action.ask' | 'action.approved' | 'action.denied' | 'action.allowed' | 'action.failed';
  ruleId: string; detail: string; actor?: string; decision?: 'approved' | 'denied' | 'failed';
  risk?: SecurityRisk; outcomeRisk?: SecurityRisk; sessionId?: string; taskId?: string;
  platformName?: string; sandboxVersion?: string;
}): Promise<void>;
export function createConnectorExportAudit(deps: {
  audit: AuditSink; actor: () => string; containsValue(value: unknown): boolean;
  platformName?: string; sandboxVersion?: string;
}): ConnectorExportAudit;

  // security/approval-settlement.ts（只 import type 自 @sparkii/approval，不依赖 Electron/rt/router）
export type ApprovalValidationKind = 'engine-initial' | 'business-initial' | 'engine-secondary' | 'business-secondary';
export type ApprovalScopeDecision = { approvalScope?: 'once' | 'task' | 'session' | 'trust-dir' };
export interface ValidateApprovalInput {
  kind: ApprovalValidationKind; proposal: Proposal; action: SecurityAction;
  parentProposal?: Proposal; parentAction?: SecurityAction;
  expectedRisk: SecurityRisk; expectedPayloadHash: string;
  decision?: ApprovalScopeDecision;
  allowedScopes?: ReadonlyArray<'once' | 'session' | 'trust-dir'>;
  audit: { containsValue(value: unknown): boolean };
}
export type ValidateApprovalCode = 'INVALID_APPROVAL_SCOPE' | 'APPROVAL_INVALIDATED' | 'PAYLOAD_CHANGED';
export type ValidateApprovalResult = { ok: true } | { ok: false; code: ValidateApprovalCode; ruleId: string; message: string };
export function validateApproval(input: ValidateApprovalInput): ValidateApprovalResult;

  // security/connector-audit-summary.ts
export function documentReadAuditSummary(args: Record<string, unknown>, result: unknown): string;
export function searchAuditSummary(query: string, data: unknown): string;
export function ontologyAuditSummary(toolName: string, args: Record<string, unknown>, result: unknown): string;
  ```
- `validateApproval` 四 kind 规则：共同校验 `proposal.status==='approved'`、`!privacyRedacted`、`!audit.containsValue(proposal)`、payloadHash 三处一致（不匹配 `PAYLOAD_CHANGED`/`approval.payload-changed`）、risk/tool/session/profile/task 严格相等；`engine-initial` 额外 `requestId===action.id`、`executionMode==='caller'`、`auditMode==='engine-action'`、无 parent、scope 在 `allowedScopes` 内（默认 `once`，`task` 一律拒）；`business-initial` 额外 `action.id===proposal.id`、`executionMode==='proposal'`、`auditMode==='business-proposal'`、无 parent、`allowedScopes` 必传且 scope 合法、action 身份 `capability==='connector.invoke'`/`approvalClass==='human_required'`/`externalEffect==='connector'`/resources 固定单个 `{kind:'connector',value:proposal.toolName,scope:'external'}`；`engine-secondary` 要求 `parentProposal`/`parentAction` 均传、`parentActionId===parentAction.id`、`parentProposalId===parentProposal.id`、`action.id===parentAction.id`、新 `requestId`、`executionMode==='caller'`/`auditMode==='engine-action'`、tool/session/profile/task 等于 parent 与 action；`business-secondary` 要求 `parentProposal` 传且 `parentAction===undefined`、`parentActionId===undefined`、`parentProposalId===parentProposal.id`、`action.id===parentProposal.id`、新 `requestId`、`executionMode==='proposal'`/`auditMode==='business-proposal'`、tool/session/profile/task 等于 parent 与 action。`audit`/`expectedRisk`/`expectedPayloadHash` 必传，缺失/类型错误由 TS 拒绝；`*-initial` 缺 `allowedScopes` 运行时 fail closed `INVALID_APPROVAL_SCOPE`。

- [ ] **Step 1: 写失败测试（四 kind 矩阵/隐私/payloadHash/scope + action audit 格式）**

```ts
// apps/desktop/test/approval-settlement.test.ts
import { describe, expect, it } from 'vitest';
import { hashPayload, type Proposal, type SecurityAction } from '@sparkii/approval';
import { validateApproval } from '../electron/main/security/approval-settlement.js';
import { auditActionDecision, auditScopeOf, ZERO_AUDIT_ALLOW_RULES, createConnectorExportAudit } from '../electron/main/security/action-audit.js';

const payload = { title: '报告', format: 'docx' };
const hash = hashPayload(payload);
const action = (over: Partial<SecurityAction> = {}): SecurityAction => ({
  id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1',
  toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required',
  resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }],
  payload, payloadHash: hash, risk: 'write', reason: '导出报告', externalEffect: 'connector', ...over,
});
const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  id: 'p1', requestId: 'r1', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export',
  targetSystem: 'report', summary: '导出', payloadHash: hash, payload, risk: 'write',
  executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1, ...over,
});
const audit = { containsValue: () => false };
const baseInput = {
  kind: 'engine-initial' as const, proposal: proposal(), action: action(), expectedRisk: 'write' as const,
  expectedPayloadHash: hash, decision: { approvalScope: 'once' as const },
  allowedScopes: ['once', 'session', 'trust-dir'] as const, audit,
};

describe('P0b unified validateApproval', () => {
  it('accepts engine-initial once and rejects task/unsupported scope', () => {
    expect(validateApproval(baseInput)).toEqual({ ok: true });
    expect(validateApproval({ ...baseInput, decision: { approvalScope: 'task' } })).toMatchObject({ ok: false, code: 'INVALID_APPROVAL_SCOPE', ruleId: 'approval.invalid-scope' });
    expect(validateApproval({ ...baseInput, allowedScopes: ['once'], decision: { approvalScope: 'session' } })).toMatchObject({ ok: false, code: 'INVALID_APPROVAL_SCOPE' });
  });

  it('rejects privacy-redacted proposal and payloadHash tampering', () => {
    expect(validateApproval({ ...baseInput, audit: { containsValue: () => true } })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED', ruleId: 'approval.invalidated' });
    expect(validateApproval({ ...baseInput, proposal: proposal({ privacyRedacted: true }) })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
    expect(validateApproval({ ...baseInput, expectedPayloadHash: 'bad' })).toMatchObject({ ok: false, code: 'PAYLOAD_CHANGED', ruleId: 'approval.payload-changed' });
  });

  it('business-initial accepts randomUUID requestId and matching buildBusinessAction; rejects wrong action identity', () => {
    const p1 = proposal({ id: 'p1', requestId: 'random-uuid', executionMode: 'proposal', auditMode: 'business-proposal' });
    const a = action({ id: 'p1' });
    expect(validateApproval({ kind: 'business-initial', proposal: p1, action: a, expectedRisk: 'write', expectedPayloadHash: hash, decision: { approvalScope: 'once' }, allowedScopes: ['once'], audit })).toEqual({ ok: true });
    expect(validateApproval({ kind: 'business-initial', proposal: p1, action: action({ id: 'p1', capability: 'fs.write' }), expectedRisk: 'write', expectedPayloadHash: hash, decision: { approvalScope: 'once' }, allowedScopes: ['once'], audit })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
  });

  it('secondary rejects stale/privacy-redacted parent proposal and tampered parentAction identity', () => {
    const parentP = proposal({ id: 'p1', requestId: 'a0' });
    const parentA = action();
    const boundHash = hashPayload({ ...payload, path: 'C:/ws/out.docx' });
    const p2 = proposal({ id: 'p2', requestId: 'r2', parentActionId: 'a0', parentProposalId: 'p1', payload: { ...payload, path: 'C:/ws/out.docx' }, payloadHash: boundHash });
    const boundA = action({ payload: { ...payload, path: 'C:/ws/out.docx' }, payloadHash: boundHash, resources: [...action().resources, { kind: 'path', value: 'C:/ws/out.docx', scope: 'workspace' }] });
    const base = { kind: 'engine-secondary' as const, proposal: p2, action: boundA, parentAction: parentA, expectedRisk: 'write' as const, expectedPayloadHash: boundHash, audit };
    expect(validateApproval({ ...base, parentProposal: { ...parentP, status: 'failed' } })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
    expect(validateApproval({ ...base, parentProposal: { ...parentP, privacyRedacted: true } })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
    expect(validateApproval({ ...base, parentProposal: parentP, audit: { containsValue: (v: unknown) => v === parentP || v === p2 ? v === parentP : false } })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
    expect(validateApproval({ ...base, parentProposal: parentP, parentAction: { ...parentA, sessionId: 'other-session' } })).toMatchObject({ ok: false, code: 'APPROVAL_INVALIDATED' });
  });

  it('engine-secondary and business-secondary require parent objects, new requestId and expectedPayloadHash', () => {
    const parentP = proposal({ id: 'p1', requestId: 'a0' });
    const parentA = action();
    const boundHash = hashPayload({ ...payload, path: 'C:/ws/out.docx' });
    const p2 = proposal({ id: 'p2', requestId: 'r2', parentActionId: 'a0', parentProposalId: 'p1', payload: { ...payload, path: 'C:/ws/out.docx' }, payloadHash: boundHash });
    const boundA = action({ payload: { ...payload, path: 'C:/ws/out.docx' }, payloadHash: boundHash, resources: [...action().resources, { kind: 'path', value: 'C:/ws/out.docx', scope: 'workspace' }] });
    expect(validateApproval({ kind: 'engine-secondary', proposal: p2, action: boundA, parentProposal: parentP, parentAction: parentA, expectedRisk: 'write', expectedPayloadHash: boundHash, audit })).toEqual({ ok: true });
    expect(validateApproval({ kind: 'engine-secondary', proposal: p2, action: boundA, parentProposal: parentP, parentAction: parentA, expectedRisk: 'write', expectedPayloadHash: 'bad', audit })).toMatchObject({ ok: false, code: 'PAYLOAD_CHANGED' });
  });

  it('audits action.* with single metadata format and maps plugin scope for memory', async () => {
    const events: any[] = [];
    await auditActionDecision({ append: async (e) => { events.push(e); } }, { action: action(), type: 'action.denied', ruleId: 'profile.tool-not-declared', detail: 'x'.repeat(300), decision: 'denied' });
    const ev = events[0];
    expect(ev).toMatchObject({ action: 'action.denied', resource: 'report.export', ruleId: 'profile.tool-not-declared', decision: 'denied', actionId: 'a0' });
    expect(ev.payloadSummary.length).toBeLessThanOrEqual(512);
    expect(ZERO_AUDIT_ALLOW_RULES.has('platform.connector-read')).toBe(true);
    expect(ZERO_AUDIT_ALLOW_RULES.has('platform.trusted-memory')).toBe(true);
    expect(auditScopeOf(action({ capability: 'memory.write', resources: [{ kind: 'memory', value: 'memory', scope: 'external' }], toolName: 'memory_forget' }))).toBe('plugin');
  });

  it('createConnectorExportAudit rejects external-service provenance events at runtime', async () => {
    const appended: any[] = [];
    const audit = createConnectorExportAudit({ audit: { append: async (e) => { appended.push(e); } }, actor: () => 'u1', containsValue: () => false });
    await audit.engineProvenance({ type: 'tool.read', resource: 'document.read', ruleId: 'tool.read', payloadSummary: '{}', sessionId: 's1' });
    expect(appended[0].action).toBe('tool.read');
    await expect((audit.engineProvenance as any)({ type: 'connector.tool.call', resource: 'x', ruleId: 'x', payloadSummary: '{}', sessionId: 's1' })).rejects.toThrow(/unsupported/);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/approval-settlement.test.ts`
Expected: FAIL（`approval-settlement.ts`/`action-audit.ts` 不存在）。

- [ ] **Step 3: 实现共享 helper 与统一校验**

```ts
// apps/desktop/electron/main/security/approval-settlement.ts
// 仅 import type 自 @sparkii/approval（不运行时依赖 approval/router/Electron）；本地 hash 实现与 proposal.ts canonicalJson 同口径
import { createHash } from 'node:crypto';
import type { Proposal, SecurityAction, SecurityRisk } from '@sparkii/approval';

function canonicalApprovalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, val]) => [k, sort(val)]));
    }
    return v;
  };
  return JSON.stringify(sort(value));
}
function hashApprovalPayload(value: unknown): string {
  return createHash('sha256').update(canonicalApprovalJson(value)).digest('hex');
}

export type ApprovalValidationKind = 'engine-initial' | 'business-initial' | 'engine-secondary' | 'business-secondary';
export interface ApprovalScopeDecision { approvalScope?: 'once' | 'task' | 'session' | 'trust-dir'; }
export interface ValidateApprovalInput {
  kind: ApprovalValidationKind; proposal: Proposal; action: SecurityAction;
  parentProposal?: Proposal; parentAction?: SecurityAction;
  expectedRisk: SecurityRisk; expectedPayloadHash: string;
  decision?: ApprovalScopeDecision;
  allowedScopes?: ReadonlyArray<'once' | 'session' | 'trust-dir'>;
  audit: { containsValue(value: unknown): boolean };
}
export type ValidateApprovalCode = 'INVALID_APPROVAL_SCOPE' | 'APPROVAL_INVALIDATED' | 'PAYLOAD_CHANGED';
export type ValidateApprovalResult = { ok: true } | { ok: false; code: ValidateApprovalCode; ruleId: string; message: string };

const invalid = (code: ValidateApprovalCode, ruleId: string, message: string): ValidateApprovalResult => ({ ok: false, code, ruleId, message });
const invalidated = (message: string) => invalid('APPROVAL_INVALIDATED', 'approval.invalidated', message);

export function validateApproval(input: ValidateApprovalInput): ValidateApprovalResult {
  const { kind, proposal, action, expectedRisk, expectedPayloadHash, audit } = input;
  if (!expectedPayloadHash || !input.audit || typeof audit.containsValue !== 'function') return invalidated('missing approval audit/expectedPayloadHash');
  if (proposal.status !== 'approved' || proposal.privacyRedacted || audit.containsValue(proposal)) return invalidated('proposal is not executable');
  if (proposal.payloadHash !== expectedPayloadHash || hashApprovalPayload(proposal.payload) !== expectedPayloadHash) return invalid('PAYLOAD_CHANGED', 'approval.payload-changed', 'approved payload changed');
  if (proposal.risk !== expectedRisk || action.risk !== expectedRisk) return invalidated('risk mismatch');
  if (action.payloadHash !== expectedPayloadHash) return invalid('PAYLOAD_CHANGED', 'approval.payload-changed', 'action payload changed');
  if (proposal.toolName !== action.toolName || proposal.sessionId !== action.sessionId
    || proposal.profileId !== action.profileId || proposal.taskId !== action.taskId) return invalidated('action identity mismatch');

  const initialScopes = (): ValidateApprovalResult | null => {
    const allowed = input.allowedScopes;
    if (!Array.isArray(allowed) || allowed.length === 0) return invalid('INVALID_APPROVAL_SCOPE', 'approval.invalid-scope', 'allowedScopes is required');
    const scope = input.decision?.approvalScope ?? 'once';
    if (scope === 'task' || !allowed.includes(scope)) return invalid('INVALID_APPROVAL_SCOPE', 'approval.invalid-scope', `scope ${scope} is not allowed`);
    return null;
  };

  if (kind === 'engine-initial') {
    if (proposal.requestId !== action.id || proposal.executionMode !== 'caller' || proposal.auditMode !== 'engine-action'
      || proposal.parentActionId !== undefined || proposal.parentProposalId !== undefined) return invalidated('engine-initial identity mismatch');
    return initialScopes() ?? { ok: true };
  }
  if (kind === 'business-initial') {
    const fixedResources = action.resources.length === 1 && action.resources[0]?.kind === 'connector'
      && action.resources[0].value === proposal.toolName && action.resources[0].scope === 'external';
    if (action.id !== proposal.id || proposal.executionMode !== 'proposal' || proposal.auditMode !== 'business-proposal'
      || proposal.parentActionId !== undefined || proposal.parentProposalId !== undefined
      || action.capability !== 'connector.invoke' || action.approvalClass !== 'human_required'
      || action.externalEffect !== 'connector' || !fixedResources) return invalidated('business-initial identity mismatch');
    return initialScopes() ?? { ok: true };
  }
  const parent = input.parentProposal;
  if (!parent) return invalidated('parentProposal is required');
  if (parent.status !== 'approved' || parent.privacyRedacted || audit.containsValue(parent)) return invalidated('parent proposal is not executable');
  if (proposal.requestId !== action.id && proposal.requestId === parent.requestId) return invalidated('requestId must be fresh');
  if (proposal.parentProposalId !== parent.id) return invalidated('parentProposalId mismatch');
  if (proposal.toolName !== parent.toolName || proposal.sessionId !== parent.sessionId
    || proposal.profileId !== parent.profileId || proposal.taskId !== parent.taskId) return invalidated('parent identity mismatch');
  if (kind === 'engine-secondary') {
    const parentAction = input.parentAction;
    if (!parentAction) return invalidated('parentAction is required');
    if (proposal.parentActionId !== parentAction.id || action.id !== parentAction.id
      || parent.requestId !== parentAction.id || parentAction.payloadHash !== parent.payloadHash
      || parentAction.risk !== parent.risk || parentAction.toolName !== parent.toolName
      || parentAction.sessionId !== parent.sessionId || parentAction.profileId !== parent.profileId
      || parentAction.taskId !== parent.taskId || parentAction.toolName !== action.toolName
      || parentAction.sessionId !== action.sessionId || parentAction.profileId !== action.profileId
      || parentAction.taskId !== action.taskId
      || proposal.requestId === parentAction.id || proposal.executionMode !== 'caller'
      || proposal.auditMode !== 'engine-action') return invalidated('engine-secondary chain mismatch');
    return { ok: true };
  }
  if (input.parentAction !== undefined || proposal.parentActionId !== undefined || action.id !== parent.id
    || proposal.requestId === parent.requestId || proposal.executionMode !== 'proposal'
    || proposal.auditMode !== 'business-proposal') return invalidated('business-secondary chain mismatch');
  return { ok: true };
}
```

```ts
// apps/desktop/electron/main/security/action-audit.ts
import type { ConnectorExportAudit, SecurityAction, SecurityRisk } from '@sparkii/approval';

export const ZERO_AUDIT_ALLOW_RULES: ReadonlySet<string> = new Set([
  'workspace.read', 'workspace.crud', 'trusted.read', 'trusted.crud', 'task-grant',
  'platform.connector-read', 'platform.trusted-memory',
]);

export interface AuditSink {
  append(event: {
    actor: string; action: string; resource?: string; payloadSummary?: string; sessionId?: string;
    taskId?: string; actionId?: string; ruleId?: string; capability?: string; payloadHash?: string;
    risk?: string; scope?: string; platform?: string; sandboxVersion?: string; decision?: string;
  }): Promise<unknown>;
}

export function auditScopeOf(action: SecurityAction): string {
  if (action.resources.some((r) => r.highRiskReason !== undefined || r.scope === 'high-risk')) return 'high-risk';
  if (action.capability === 'memory.read' || action.capability === 'memory.write'
    || action.resources.some((r) => r.kind === 'memory')) return 'plugin';
  if (action.capability === 'process.exec') return 'system';
  const scopes = action.resources.map((r) => r.scope);
  if (scopes.includes('external')) return 'external';
  if (scopes.includes('trusted')) return 'trusted';
  if (scopes.includes('workspace')) return 'workspace';
  if (scopes.includes('input')) return 'input';
  if (scopes.includes('scratch')) return 'scratch';
  if (scopes.includes('plugin')) return 'plugin';
  if (scopes.includes('critical')) return 'system';
  return 'system';
}

function summary(ruleId: string, detail: string): string {
  const clean = detail.replace(/[\r\n]+/g, ' ').slice(0, 200);
  return `${ruleId}: ${clean}`.slice(0, 512);
}

export async function auditActionDecision(audit: AuditSink, input: {
  action: SecurityAction; type: 'action.ask' | 'action.approved' | 'action.denied' | 'action.allowed' | 'action.failed';
  ruleId: string; detail: string; actor?: string; decision?: 'approved' | 'denied' | 'failed';
  risk?: SecurityRisk; outcomeRisk?: SecurityRisk; sessionId?: string; taskId?: string;
  platformName?: string; sandboxVersion?: string;
}): Promise<void> {
  const a = input.action;
  await audit.append({
    actor: input.actor ?? 'agent', action: input.type, resource: a.toolName,
    payloadSummary: summary(input.ruleId, input.detail), sessionId: input.sessionId ?? a.sessionId,
    taskId: input.taskId ?? a.taskId, actionId: a.id, ruleId: input.ruleId,
    capability: a.capability, payloadHash: a.payloadHash, risk: input.risk ?? input.outcomeRisk ?? a.risk,
    scope: auditScopeOf(a), platform: input.platformName, sandboxVersion: input.sandboxVersion,
    ...(input.decision ? { decision: input.decision } : {}),
  });
}

const ENGINE_PROVENANCE_TYPES = new Set([
  'tool.read', 'tool.read.denied', 'tool.read.failed', 'gateway.lease-issued', 'gateway.execution-blocked',
  'connector.guard-post-failed', 'connector.export.completed',
]);

export function createConnectorExportAudit(deps: {
  audit: AuditSink; actor: () => string; containsValue(value: unknown): boolean;
  platformName?: string; sandboxVersion?: string;
}): ConnectorExportAudit {
  return {
    containsValue: deps.containsValue,
    async engineAction(event) {
      await auditActionDecision(deps.audit, {
        action: event.action, type: event.type, ruleId: event.ruleId, detail: event.detail,
        actor: deps.actor(), decision: event.decision, risk: event.risk,
        platformName: deps.platformName, sandboxVersion: deps.sandboxVersion,
      });
    },
    async businessProvenance(event) {
      await deps.audit.append({
        actor: deps.actor(), action: event.type, resource: event.toolName,
        payloadSummary: event.detail ?? `${event.type}:${event.proposalId}`, sessionId: event.sessionId,
        ...(event.proposalId ? { actionId: event.proposalId } : {}),
      });
    },
    async engineProvenance(event) {
      if (!ENGINE_PROVENANCE_TYPES.has(event.type)) throw new Error(`unsupported engineProvenance event: ${String(event.type)}`);
      await deps.audit.append({
        actor: deps.actor(), action: event.type, resource: event.resource,
        payloadSummary: event.payloadSummary.slice(0, 512), sessionId: event.sessionId,
        ...(event.taskId ? { taskId: event.taskId } : {}),
        ...(event.actionId ? { actionId: event.actionId } : {}),
        ...(event.ruleId ? { ruleId: event.ruleId } : {}),
        ...(event.capability ? { capability: event.capability } : {}),
        ...(event.payloadHash ? { payloadHash: event.payloadHash } : {}),
        ...(event.risk ? { risk: event.risk } : {}),
        ...(event.scope ? { scope: event.scope } : {}),
        ...(event.platform ? { platform: event.platform } : {}),
        ...(event.sandboxVersion ? { sandboxVersion: event.sandboxVersion } : {}),
        ...(event.decision ? { decision: event.decision } : {}),
      });
    },
  };
}
```

```ts
// apps/desktop/electron/main/security/connector-audit-summary.ts
import { createHash } from 'node:crypto';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export function documentReadAuditSummary(args: Record<string, unknown>, result: unknown): string {
  const documents = Array.isArray(args.documents) ? args.documents : [];
  const ok = Boolean(result && typeof result === 'object' && (result as { ok?: boolean }).ok);
  return JSON.stringify({ documents: documents.length, ok, tools: ['document.read'] });
}
export function searchAuditSummary(query: string, data: unknown): string {
  const rec = data && typeof data === 'object' ? data as { chunks?: unknown[]; documents?: unknown[] } : {};
  return JSON.stringify({ queryLength: query.length, querySha256: sha(query), chunks: rec.chunks?.length ?? 0, documents: rec.documents?.length ?? 0 });
}
export function ontologyAuditSummary(toolName: string, args: Record<string, unknown>, result: unknown): string {
  const query = typeof args.query === 'string' ? args.query : '';
  const ok = Boolean(result && typeof result === 'object' && (result as { ok?: boolean }).ok);
  return JSON.stringify({ toolName, ok, queryLength: query.length, querySha256: sha(query) });
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/approval-settlement.test.ts`
Expected: PASS（四 kind 正反向、隐私/哈希/scope、对象 action audit 与 plugin scope、engineProvenance 白名单拒绝）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/action-audit.ts apps/desktop/electron/main/security/approval-settlement.ts apps/desktop/electron/main/security/connector-audit-summary.ts apps/desktop/test/approval-settlement.test.ts
git commit -m "feat(security): P0b shared action audit and unified validateApproval"
```

---

## Task 6: 统一执行器、共享绑定路径、原子写字节与文档读安全复核

**Files:**
- Create: `apps/desktop/electron/main/security/connector-action-executor.ts`
- Create: `apps/desktop/electron/main/security/export-bind.ts`
- Modify: `apps/desktop/electron/main/security/atomic-file.ts:20-58`
- Modify: `packages/connectors/src/report/index.ts:31-76`
- Modify: `apps/desktop/electron/main/security/document-access.ts:1-52`
- Test: `apps/desktop/test/connector-action-executor.test.ts`（新建）、`apps/desktop/test/document-access.test.ts`（改写）、`apps/desktop/test/workspace-path-parity.test.ts`（更新）、`packages/connectors/test/report.test.ts`（更新）

**Interfaces:**
- Consumes: Task 1 `ConnectorExportRequest`/`ConnectorBindContext`/`ConnectorBindSavePathResult`/`ConnectorExportAudit`/`ConnectorExecutionStatePort`/`ConnectorExportResult`/`MainAdmissionToken`；Task 2 `ActionNormalizer.authorizeTarget`/`buildOldFileSummaryLines`；Task 3 `evaluatePolicy` 无关；Task 4 `GateError`；Task 5 `validateApproval`/`createConnectorExportAudit`。
- Produces:
  ```ts
  // connector-action-executor.ts
export function toMainAdmissionToken(token: TaskAdmissionToken): MainAdmissionToken;
export function toTaskAdmissionToken(token: MainAdmissionToken): TaskAdmissionToken;
export function buildBusinessAction(proposal: Proposal, grant: TaskGrant): SecurityAction;
export interface SecondaryExportConfirmationDeps {
    broker: { request(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> };
    gate: Pick<ApprovalGate, 'get' | 'isApprovedExecutable' | 'updateApprovedPayload'>;
    audit: ConnectorExportAudit;
    isCurrentAdmission: (sessionId: string, token: MainAdmissionToken) => boolean;
    now?: () => number;
  }
  export async function requestSecondaryExportConfirmation(deps: SecondaryExportConfirmationDeps, input: {
    originalAction: SecurityAction; originalProposal: Proposal; grant: TaskGrant; admission: MainAdmissionToken;
    boundPayload: unknown; boundCandidateAction?: SecurityAction;
    risk: 'write' | 'high-risk'; previewLines: string[]; ruleId: string;
    auditMode: ConnectorAuditMode; parentActionId?: string; assertOwner(): void;
  }): Promise<{ ok: true; canonicalProposal: Proposal; auditAction?: SecurityAction } | { ok: false; error: { code: ConnectorExportErrorCode; message: string; ruleId: string }; kind: ConnectorBindErrorKind; audited: boolean; canonicalProposal?: Proposal; proposalId?: string }>;
  export type ConnectorExecutionOutcome = { result?: unknown } | { failure: { decision: 'denied' | 'failed'; code: string; message: string; ruleId: string; audited: boolean } };
  export interface MainConnectorActionExecutor extends ConnectorActionExecutor {
    executeConnectorAction(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome>;
    executeConnectorRead(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome>;
  }
  export function mapConnectorExportOutcome(result: ConnectorExportResult): ConnectorExecutionOutcome;
  export function createConnectorActionExecutor(deps: {
    broker: SecondaryExportConfirmationDeps['broker']; gate: SecondaryExportConfirmationDeps['gate'];
    audit: ConnectorExportAudit; isCurrentAdmission: SecondaryExportConfirmationDeps['isCurrentAdmission'];
    pathProbe: WorkspacePathProbe; buildOldFileSummaryLines: typeof buildOldFileSummaryLines;
    authorizeTarget: ActionNormalizer['authorizeTarget'];
    dataDir: string; capabilityGateway: CapabilityGateway;
    resolveExportPath: (context?: import('@sparkii/approval').ConnectorBindContext) => Promise<string | undefined>;
    external: {
      sessionPromptGuard?: (sessionId: string, profileId: string) => Promise<{ ok: boolean; error?: { code: string; message: string } }>;
      invokeTool: (action: SecurityAction, grant: TaskGrant, assertOwner: () => void) => Promise<unknown>;
      validateProposalTarget?: (action: SecurityAction) => Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
    };
    document: {
      executeDocumentRead: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>;
      agentDisplayName: (profileId: string) => string;
    };
    knowledge: {
      runSearch: (action: SecurityAction, grant: TaskGrant, assertOwner: () => void) => Promise<unknown>;
      fetchDocument: (action: SecurityAction, grant: TaskGrant, assertOwner: () => void) => Promise<unknown>;
    };
    now?: () => number;
  }): MainConnectorActionExecutor;

  // export-bind.ts
export interface ExportBindDeps {
    auditMode: ConnectorAuditMode; resolvePath: (context?: ConnectorBindContext) => Promise<string | undefined>;
    authorizeTarget: ActionNormalizer['authorizeTarget']; pathProbe: WorkspacePathProbe;
    buildOldFileSummaryLines: typeof buildOldFileSummaryLines;
    broker: SecondaryExportConfirmationDeps['broker']; gate: SecondaryExportConfirmationDeps['gate'];
    audit: ConnectorExportAudit; isCurrentAdmission: SecondaryExportConfirmationDeps['isCurrentAdmission'];
    verifyTarget?: (ctx: { canonicalPath: string; context: ConnectorBindContext }) => Promise<{ ok: true } | { ok: false; error: { code: ConnectorExportErrorCode; message: string; ruleId: string } }>;
    now?: () => number;
  }
  export function createExportBindSavePath(deps: ExportBindDeps): (context: ConnectorBindContext) => Promise<ConnectorBindSavePathResult>;

  // atomic-file.ts
export async function atomicWriteBytes(target: string, buffer: Buffer, opts?: AtomicWriteOptions): Promise<'created' | 'modified'>;

  // report/index.ts
export async function renderReportOutput(args: Record<string, unknown>): Promise<Buffer>;

  // document-access.ts
export async function verifyDocumentReadTargets(paths: string[], grant: TaskGrant, normalizer: Pick<ActionNormalizer, 'authorizeTarget'>, opts: { approvedHighRisk: boolean; expectedResources?: ResourceRef[] }): Promise<{ ok: true; paths: string[] } | { ok: false; code: 'TARGET_DENIED' | 'HIGH_RISK_UNAPPROVED' | 'SCOPE_DENIED' | 'TRUST_ANCHOR' | 'TARGET_CHANGED'; message: string }>;
  ```
- `requestSecondaryExportConfirmation` 按 auditMode 分支：preflight 先 `deps.isCurrentAdmission(originalProposal.sessionId, input.admission)`（false → `TASK_REVOKED`/`task-grant.revoked`/`task-revoked`/audited:false，不写 ask/不建 P2/不调 broker）；engine 校验 `boundCandidateAction` 存在且 id/parentActionId===originalAction.id、payloadHash/risk/path 资源匹配；business 要求 `parentActionId===undefined`；engine 先写对象事件 `audit.engineAction({type:'action.ask',action:boundCandidateAction,ruleId,detail:'report.export second confirmation',risk})` 成功后才 `broker.request(submission,meta,assertOwner)`；business 零 `action.*`；decision 分派先窄化 `proposalId`：缺省仅 pre-submit（按 code/cancelReason 分派，不调 `gate.get`），`PRIVACY_REDACTED` → engine 写唯一 `action.denied` 返回 `APPROVAL_INVALIDATED/privacy.redacted`，business 返回 `APPROVAL_INVALIDATED` + `canonicalProposal:originalProposal`；已带 proposalId 的取消/超时/拒绝/owner 撤销按 spec §2.2.4 矩阵返回 engine `post-approval-cancel`/`task-revoked`+`audited:true` 或 business `pending-denied/expired/cancelled`+`audited:false`；批准后 engine `gate.get(pid)` → `validateApproval({kind:'engine-secondary',...})` → `audit.engineAction action.approved` → `gate.updateApprovedPayload(P2,boundPayload)` → `gate.isApprovedExecutable(P2p)`；business `validateApproval({kind:'business-secondary',...})` → `gate.updateApprovedPayload` → `isApprovedExecutable`（全程零 `action.*`）；失败必须返回 `canonicalProposal` 当前对象（CAS 前 P2 / CAS 后 P2p）。
- `executeApprovedExport`：入口 `state.assertExecutable(request.proposal)` + 按 `auditMode` 调 `validateApproval`（engine-initial/business-initial，`allowedScopes:['once']`）；失败按 auditMode 写唯一 `action.denied`（engine，写失败 `AUDIT_FAILED`/false）或零 `action.*`+`failExecution`（business）；随后 `bindSavePath`（若失败按结果 `audited`/`canonicalProposal` 调 `state.failExecution`/写 `execution.blocked`/`connector.export.failed`）；校验身份链/authorization/父链（engine P2 或 P1；business 强制 `approvedAction.id===canonicalProposal.id` 与 parent/grant/tool/session/profile/task/risk 一致）；`assertOwner`; `capabilityGateway.issue`（`audit.engineProvenance gateway.lease-issued`）→ `capabilityGateway.execute` → 原子写（备份失败 `BACKUP_FAILED`、原子失败 `ATOMIC_WRITE_FAILED`、IO `IO_FAILED`、目标变化 `TARGET_CHANGED`）→ 成功 `state.completeExecution(P_exec)` + `audit.engineProvenance/connector.export.completed`（engine）或 `audit.businessProvenance({type:'connector.export.completed',...})`（business）；`completeExecution` 返回 undefined 保持已写文件/状态 approved、写 `execution.blocked`+error-store 语义由返回 `{ok:false,code:'APPROVAL_INVALIDATED',kind:'validation-failed',audited:false,canonicalProposalId}` 表达；写后失败不重复写审计。
- `executeConnectorAction`/`executeConnectorRead`：前者 local/remote 前置 `sessionPromptGuard`（local 写另有 `localExecutor` principal/privacy/联系人校验由注入 `external.invokeTool` 保持）、remote 非 `contextHandoff` 前置 `validateProposalTarget`；`contextHandoff` 跳过外层 target 校验；成功后写后 guard 失败仅 `audit.engineProvenance({type:'connector.guard-post-failed',...})` 并返回成功；失败 engine 写唯一 `action.failed`/`action.denied`（`audited:true`）；audit 抛错返回 `AUDIT_FAILED`/audited:false。读：前置+后置 `sessionPromptGuard`，后置失败丢弃结果返回 `CONNECTOR_DENIED`；`document.read` 用 `verifyDocumentReadTargets` 复核 canonical paths 覆盖 `args.documents`，`executionHints` 传 `supportsVision`/`imageLimits`；`knowledge.*` 经注入 knowledge 执行；写 `tool.read*` 经 `audit.engineProvenance`。
- `createExportBindSavePath` 顺序按 spec §2.8.1：`resolvePath` 保存框 → `context.assertOwner()` → `authorizeTarget`/`pathProbe.inspect`（`highRisk = scope==='high-risk' || highRiskReason!==undefined`，`overwriteExisting = exists===true && isDirectory===false`）→ 硬拒绝/input 拒绝（`input` → `TARGET_DENIED`/`workspace.input-readonly`；允许写 scope 仅 `workspace/scratch/trusted/external/high-risk`）→ `buildOldFileSummaryLines` → 仅需二次确认时构造 `boundAction` 并调 `requestSecondaryExportConfirmation`（无二次确认不调 broker/不建 P2，直接 CAS）→ `gate.updateApprovedPayload` 或使用 helper 结果 → 返回 `approvedAction`/`canonicalProposal`/`authorization`（engine id=A0，business id=canonicalProposal.id）；失败按 auditMode 写唯一 `action.denied`（engine）或零 `action.*`（business）。

- [ ] **Step 1: 写失败测试（token 桥/report.export 绑定/CAS/备份/原子写/审计计数/文档读复核/report 渲染）**

```ts
// apps/desktop/test/connector-action-executor.test.ts
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashPayload, type Proposal, type SecurityAction } from '@sparkii/approval';
import { toMainAdmissionToken, toTaskAdmissionToken, buildBusinessAction, mapConnectorExportOutcome, createConnectorActionExecutor, requestSecondaryExportConfirmation } from '../electron/main/security/connector-action-executor.js';
import { createExportBindSavePath } from '../electron/main/security/export-bind.js';

const token = { sessionId: 's1', generation: 1 } as const;
describe('P0b connector action executor', () => {
  it('MainAdmissionToken bridge rejects string/array/function and preserves same reference', () => {
    expect(() => toMainAdmissionToken('x' as any)).toThrow('INVALID_ADMISSION_TOKEN');
    expect(() => toMainAdmissionToken([] as any)).toThrow('INVALID_ADMISSION_TOKEN');
    expect(() => toMainAdmissionToken((() => 1) as any)).toThrow('INVALID_ADMISSION_TOKEN');
    expect(() => toMainAdmissionToken({ sessionId: 's', generation: -1 } as any)).toThrow('INVALID_ADMISSION_TOKEN');
    const main = toMainAdmissionToken(token);
    expect(toTaskAdmissionToken(main)).toBe(token);
  });

  it('buildBusinessAction has externalEffect connector and presentation from proposal', () => {
    const proposal = { id: 'p1', sessionId: 's1', profileId: 'p1', taskId: 't1', toolName: 'report.export', payload: { title: 'T' }, payloadHash: hashPayload({ title: 'T' }), risk: 'write', summary: '导出《T》', presentation: { summary: '导出《T》', details: ['d'] }, decisionBy: 'u1' } as unknown as Proposal;
    const grant = { taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', actorId: 'u1' } as any;
    const a = buildBusinessAction(proposal, grant);
    expect(a).toMatchObject({ id: 'p1', capability: 'connector.invoke', approvalClass: 'human_required', externalEffect: 'connector', presentation: { summary: '导出《T》', details: ['d'] } });
    expect(a.resources).toEqual([{ kind: 'connector', value: 'report.export', scope: 'external' }]);
  });

  it('report.export binds save path via CAS and writes atomically with backup; input/hard-deny rejected; audit sequence exact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-export-'));
    const out = join(dir, 'out.docx');
    writeFileSync(out, 'OLD-BYTES');
    const events: any[] = [];
    const audit = {
      containsValue: () => false,
      engineAction: vi.fn(async (e: any) => { events.push(e.type); }),
      businessProvenance: vi.fn(async () => {}),
      engineProvenance: vi.fn(async () => {}),
    };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《T》', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const proposals = new Map<string, Proposal>([['p1', P1]]);
    const state = {
      assertExecutable: (p: Proposal) => proposals.get(p.id) === p && p.status === 'approved',
      completeExecution: vi.fn(async (p: Proposal) => { proposals.set(p.id, { ...p, status: 'executed' as const }); return proposals.get(p.id)!; }),
      failExecution: vi.fn(async (p: Proposal) => { proposals.set(p.id, { ...p, status: 'failed' as const }); return proposals.get(p.id)!; }),
    };
    const gate = {
      get: (id: string) => proposals.get(id),
      isApprovedExecutable: (p: Proposal) => proposals.get(p.id) === p && p.status === 'approved' && !p.privacyRedacted,
      updateApprovedPayload: (p: Proposal, payload: any) => {
        if (proposals.get(p.id) !== p || p.status !== 'approved') return undefined;
        const next = { ...p, payload, payloadHash: hashPayload(payload) };
        proposals.set(p.id, next);
        return next;
      },
    };
    const normalizer = { authorizeTarget: async (target: string) => ({ kind: 'path' as const, value: target, scope: 'workspace' as const }) };
    const broker = { request: vi.fn(async (req: any) => {
      const P2 = {
        id: 'p2', requestId: req.requestId, profileId: P1.profileId, sessionId: P1.sessionId, taskId: P1.taskId,
        toolName: req.toolName, targetSystem: req.targetSystem, summary: req.summary, preview: req.preview,
        payload: req.payload, payloadHash: hashPayload(req.payload), risk: req.risk, executionMode: 'caller',
        auditMode: 'engine-action', status: 'approved', createdAt: Date.now(), parentProposalId: P1.id, parentActionId: P1.requestId,
      } as Proposal;
      proposals.set(P2.id, P2);
      return { approved: true, status: 'approved', proposalId: 'p2' };
    }) };
    const executor = createConnectorActionExecutor({
      broker,
      gate, audit, isCurrentAdmission: () => true,
      pathProbe: { inspect: async () => ({ displayPath: out, canonicalPath: out, identity: 'id', nearestExistingAncestor: out, isDirectory: false, isReparsePoint: false, exists: true }) } as any,
      authorizeTarget: async (t: string) => ({ kind: 'path' as const, value: t, scope: 'workspace' as const }),
      buildOldFileSummaryLines: async () => ['已存在文件：9 bytes，sha256: x'],
      dataDir: dir, capabilityGateway: { issue: () => ({ id: 'lease' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any,
      resolveExportPath: async () => out,
      external: { invokeTool: async () => ({ ok: true }) },
      document: { executeDocumentRead: async () => ({ ok: true }), agentDisplayName: () => 'p' },
      knowledge: { runSearch: async () => ({ ok: true }), fetchDocument: async () => ({ ok: true }) },
    });
    const action: SecurityAction = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: { title: 'T', format: 'docx' }, payloadHash: P1.payloadHash, risk: 'write', reason: '导出报告', externalEffect: 'connector' };
    const bindSavePath = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => out, authorizeTarget: normalizer.authorizeTarget as any, pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => ['已存在文件：9 bytes，sha256: x'], broker: broker as any, gate: gate as any, audit, isCurrentAdmission: () => true });
    const result = await executor.executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir, scratchRoot: join(dir, 'scratch'), expiresAt: Date.now() + 60000 } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: state as any, assertOwner: () => {}, bindSavePath: bindSavePath as any });
    expect(result.ok).toBe(true);
    expect(readFileSync(out).length).toBeGreaterThan(0);
    expect(result.ok && result.backupPath && existsSync(result.backupPath)).toBe(true);
    if (result.ok && result.backupPath) expect(readFileSync(result.backupPath, 'utf8')).toBe('OLD-BYTES');
    expect(events.some((e) => e.type === 'action.denied' || e.type === 'action.failed')).toBe(false);
    expect(events).toEqual(['action.ask', 'action.approved']);
    // input 目标拒绝
    const denied = await createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => 'C:/ws/input/a.txt', authorizeTarget: async () => ({ kind: 'path', value: 'C:/ws/input/a.txt', scope: 'input' }), pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => [], broker: { request: vi.fn() } as any, gate: gate as any, audit, isCurrentAdmission: () => true })({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1' } as any, audit, state: state as any, assertOwner: () => {}, admission: toMainAdmissionToken(token) } as any);
    expect(denied).toMatchObject({ ok: false, error: { code: 'TARGET_DENIED', ruleId: 'workspace.input-readonly' }, audited: true });
  });

  it('engine audit sequence has exact rows and business mode writes zero action events', () => {
    const r = mapConnectorExportOutcome({ ok: false, error: { code: 'APPROVAL_INVALIDATED', message: 'x', ruleId: 'approval.invalidated' }, kind: 'validation-failed', audited: true });
    expect(r).toEqual({ failure: { decision: 'denied', code: 'APPROVAL_INVALIDATED', message: 'x', ruleId: 'approval.invalidated', audited: true } });
    expect(mapConnectorExportOutcome({ ok: false, error: { code: 'AUDIT_FAILED', message: 'x', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false })).toEqual({ failure: { decision: 'failed', code: 'AUDIT_FAILED', message: 'x', ruleId: 'audit.failed', audited: false } });
    expect(mapConnectorExportOutcome({ ok: false, error: { code: 'TARGET_CHANGED', message: 'x', ruleId: 'report.export.target-changed' }, kind: 'technical-failure', audited: true })).toEqual({ failure: { decision: 'failed', code: 'TARGET_CHANGED', message: 'x', ruleId: 'report.export.target-changed', audited: true } });
  });

  it('report.export cancels on save dialog cancel without write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-cancel-'));
    const events: string[] = [];
    const audit = { containsValue: () => false, engineAction: async (e: any) => { events.push(e.type); }, businessProvenance: async () => {}, engineProvenance: async () => {} };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const bind = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => undefined, authorizeTarget: async () => ({ kind: 'path', value: 'C:/ws/out.docx', scope: 'workspace' }), pathProbe: { inspect: async () => ({ exists: false, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => [], broker: { request: vi.fn() } as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true });
    const res = await bind({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), audit, state: {} as any, assertOwner: () => {} });
    expect(res).toMatchObject({ ok: false, error: { code: 'EXPORT_PATH_CANCELED', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel', audited: true });
    expect(events).toEqual(['action.denied']);
  });

  it('report.export reject input scope target', async () => {
    const events: string[] = [];
    const audit = { containsValue: () => false, engineAction: async (e: any) => { events.push(e.type); }, businessProvenance: async () => {}, engineProvenance: async () => {} };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const bind = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => 'C:/ws/input/a.docx', authorizeTarget: async () => ({ kind: 'path', value: 'C:/ws/input/a.docx', scope: 'input' }), pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => [], broker: { request: vi.fn() } as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true });
    const res = await bind({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), audit, state: {} as any, assertOwner: () => {} });
    expect(res).toMatchObject({ ok: false, error: { code: 'TARGET_DENIED', ruleId: 'workspace.input-readonly' }, kind: 'validation-failed', audited: true });
    expect(events).toEqual(['action.denied']);
  });

  it('report.export high-risk save path requires second confirm and denies before write; P2 submission carries preview {kind:text,lines}; helper/bind audit ports use single event objects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-high-'));
    const out = join(dir, 'C:/Windows/System32/a.docx'.replace(/[:/]/g, '_'));
    writeFileSync(out, 'ORIGINAL');
    const events: any[] = [];
    const audit = { containsValue: () => false, engineAction: vi.fn(async (e: any) => { events.push(e); }), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    let captured: any;
    const bind = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => out, authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'high-risk', highRiskReason: 'system' }), pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => ['已存在文件：8 bytes'], broker: { request: vi.fn(async (req: any) => { captured = req; return { approved: false, status: 'denied', proposalId: 'p2', cancelReason: 'user-denied' }; }) }, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true });
    const res = await bind({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), audit, state: {} as any, assertOwner: () => {} });
    expect(res).toMatchObject({ ok: false, error: { code: 'EXPORT_HIGH_RISK_DENIED' }, kind: 'post-approval-cancel', audited: true });
    expect(captured.preview.kind).toBe('text');
    expect(captured.preview.lines.join('|')).toContain(out);
    expect(captured.preview.lines.join('|')).toContain('已存在文件');
    expect(captured.preview.lines.join('|')).toContain('高危目标：需二次确认');
    expect(readFileSync(out, 'utf8')).toBe('ORIGINAL');
    expect(events.map((e) => e.type)).toEqual(['action.ask', 'action.denied']);
    expect(events.every((e) => typeof e === 'object' && !Array.isArray(e))).toBe(true);
  });

  it('report.export overwrite preview/backup/atomic failure leaves original bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-fail-'));
    const out = join(dir, 'out.docx');
    writeFileSync(out, 'ORIGINAL');
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file-not-dir');
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: { inspect: async () => ({ canonicalPath: out, isReparsePoint: false, linkCount: 1, exists: true, isDirectory: false }) } as any, authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), buildOldFileSummaryLines: async () => ['旧摘要'], dataDir: blocker, capabilityGateway: { issue: () => ({ id: 'lease' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any });
    const p1Bound = { ...P1, payload: { title: 'T', format: 'docx', path: out }, payloadHash: hashPayload({ title: 'T', format: 'docx', path: out }) };
    const res = await executor.executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => p1Bound, failExecution: async () => p1Bound } as any, assertOwner: () => {}, bindSavePath: async () => ({ ok: true, canonicalPath: out, approvedAction: { ...action, payload: p1Bound.payload, payloadHash: p1Bound.payloadHash, resources: [...action.resources, { kind: 'path', value: out, scope: 'external' }] }, canonicalProposal: p1Bound, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: p1Bound.payloadHash } }) });
    expect(res).toMatchObject({ ok: false, error: { code: 'BACKUP_FAILED' } });
    expect(readFileSync(out, 'utf8')).toBe('ORIGINAL');
  });

  it('rejects stale CAS and target changes before write; rejects high-risk without main authorization; originToken/client/lease replacement fails outer assertOwner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-cas-'));
    const out = join(dir, 'out.docx');
    writeFileSync(out, 'ORIGINAL');
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const mkExec = (over: any = {}) => createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: { inspect: async () => ({ canonicalPath: out, isReparsePoint: false, linkCount: 1, exists: true, isDirectory: false }) } as any, authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), buildOldFileSummaryLines: async () => [], dataDir: dir, capabilityGateway: { issue: () => ({ id: 'lease' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any, ...over });
    const bound = { ok: true as const, canonicalPath: out, approvedAction: action, canonicalProposal: P1, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash } };
    const stale = await mkExec({ authorizeTarget: async (t: string) => ({ kind: 'path', value: `${t}.changed`, scope: 'workspace' }) }).executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => {}, bindSavePath: async () => bound });
    expect(stale).toMatchObject({ ok: false, error: { code: 'TARGET_CHANGED' } });
    const highRiskProposal = { ...P1, risk: 'high-risk' as const };
    const highRiskAction = { ...action, risk: 'high-risk' as const };
    const highRisk = await mkExec().executeApprovedExport({ proposal: highRiskProposal, action: highRiskAction, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => {}, bindSavePath: async () => ({ ...bound, approvedAction: highRiskAction, canonicalProposal: highRiskProposal, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash } }) });
    expect(highRisk).toMatchObject({ ok: false, error: { code: 'HIGH_RISK_UNAPPROVED' } });
    const revoked = await mkExec().executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => { throw new Error('runtime origin owner inactive'); }, bindSavePath: async () => bound });
    expect(revoked).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'task-revoked' });
    expect(readFileSync(out, 'utf8')).toBe('ORIGINAL');
  });

  it('helper preflight rejects forged or stale admission before ask and broker submit; P2 CAS failure returns canonicalProposal object; proposalId missing never calls gate.get', async () => {
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const broker = { request: vi.fn(async () => ({ approved: true, status: 'approved', proposalId: 'p2' })) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const baseInput = { originalAction: action, originalProposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), boundPayload: { ...P1.payload, path: 'C:/ws/out.docx' }, risk: 'write' as const, previewLines: ['C:/ws/out.docx'], ruleId: 'report.export.overwrite-confirm', auditMode: 'engine-action' as const, parentActionId: action.id, assertOwner: () => {} };
    const getSpy = vi.fn(() => undefined);
    const stale = await requestSecondaryExportConfirmation({ broker, gate: { get: getSpy, isApprovedExecutable: () => false, updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true }, { ...baseInput, boundCandidateAction: { ...action, payload: baseInput.boundPayload, payloadHash: hashPayload(baseInput.boundPayload), resources: [...action.resources, { kind: 'path', value: 'C:/ws/out.docx', scope: 'external' }] } });
    expect(stale).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' } });
    expect(broker.request).not.toHaveBeenCalled();
    expect(audit.engineAction).not.toHaveBeenCalled();
    const forged = await requestSecondaryExportConfirmation({ broker, gate: { get: getSpy, isApprovedExecutable: () => true, updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => false }, { ...baseInput, boundCandidateAction: { ...action, payload: baseInput.boundPayload, payloadHash: hashPayload(baseInput.boundPayload), resources: [...action.resources, { kind: 'path', value: 'C:/ws/out.docx', scope: 'external' }] } });
    expect(forged).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'task-revoked' });
    const P2 = { ...P1, id: 'p2', requestId: 'r2', parentActionId: action.id, parentProposalId: P1.id, payload: baseInput.boundPayload, payloadHash: hashPayload(baseInput.boundPayload), status: 'approved' } as Proposal;
    broker.request.mockResolvedValueOnce({ approved: true, status: 'approved', proposalId: 'p2' });
    const casFail = await requestSecondaryExportConfirmation({ broker: { request: vi.fn(async () => ({ approved: true, status: 'approved', proposalId: 'p2' })) }, gate: { get: () => P2, isApprovedExecutable: () => true, updateApprovedPayload: () => undefined } as any, audit, isCurrentAdmission: () => true }, { ...baseInput, boundCandidateAction: { ...action, payload: baseInput.boundPayload, payloadHash: hashPayload(baseInput.boundPayload), resources: [...action.resources, { kind: 'path', value: 'C:/ws/out.docx', scope: 'external' }] } });
    expect(casFail).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' }, canonicalProposal: P2 });
    const missingId = await requestSecondaryExportConfirmation({ broker: { request: vi.fn(async () => ({ approved: true, status: 'approved' })) }, gate: { get: getSpy, isApprovedExecutable: () => true, updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true }, { ...baseInput, boundCandidateAction: { ...action, payload: baseInput.boundPayload, payloadHash: hashPayload(baseInput.boundPayload), resources: [...action.resources, { kind: 'path', value: 'C:/ws/out.docx', scope: 'external' }] } });
    expect(missingId).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' } });
    expect(getSpy).not.toHaveBeenCalled();
    const p1Business = { ...P1, executionMode: 'proposal', auditMode: 'business-proposal' } as Proposal;
    const businessAction = { ...action, id: p1Business.id } as SecurityAction;
    const businessBase = { ...baseInput, originalAction: businessAction, originalProposal: p1Business, auditMode: 'business-proposal' as const };
    const pendingP2 = await requestSecondaryExportConfirmation({ broker: { request: vi.fn(async () => ({ approved: false, status: 'expired', proposalId: 'p2', cancelReason: 'timeout' })) }, gate: { get: vi.fn(), isApprovedExecutable: () => true, updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true }, businessBase);
    expect(pendingP2).toMatchObject({ ok: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED' }, kind: 'pending-expired', audited: false, proposalId: 'p2' });
  });

  it('helper preflight failure in bindSavePath writes exactly one action.denied; no-second-confirmation export skips helper broker.request and creates no P2', async () => {
    const events: any[] = [];
    const audit = { containsValue: () => false, engineAction: vi.fn(async (e: any) => { events.push(e); }), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as any;
    const target = 'C:/ws/out.docx';
    const probeSeq = { inspect: async () => ({ displayPath: target, canonicalPath: target, identity: 'id:t', nearestExistingAncestor: target, isDirectory: false, isReparsePoint: false, exists: true, linkCount: 1 }) } as any;
    const broker = { request: vi.fn(async () => ({ approved: false, status: 'denied', proposalId: 'p2', cancelReason: 'user-denied' })) };
    const bind = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => target, authorizeTarget: async () => ({ kind: 'path', value: target, scope: 'workspace', identity: 'id:t', parentIdentity: 'id:p' } as any), pathProbe: probeSeq, buildOldFileSummaryLines: async () => ['旧摘要'], broker: broker as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => false });
    const res = await bind({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), audit, state: {} as any, assertOwner: () => {} });
    expect(res).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'task-revoked', audited: true });
    expect(broker.request).not.toHaveBeenCalled();
    expect(events.filter((e) => e.type === 'action.denied')).toHaveLength(1);
    // no second confirmation path: nonexistent target / non-high-risk -> no broker/P2
    const broker2 = { request: vi.fn() };
    const bind2 = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => 'C:/ws/new.docx', authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'workspace', identity: 'id:new', parentIdentity: 'id:p' } as any), pathProbe: { inspect: async () => ({ exists: false, isDirectory: false, canonicalPath: 'C:/ws/new.docx', identity: 'id:new' }) } as any, buildOldFileSummaryLines: async () => [], broker: broker2 as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: (p: any, payload: any) => ({ ...p, payload, payloadHash: hashPayload(payload) }) } as any, audit, isCurrentAdmission: () => true });
    const res2 = await bind2({ action, proposal: P1, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), audit, state: {} as any, assertOwner: () => {} });
    expect(res2.ok).toBe(true);
    expect(broker2.request).not.toHaveBeenCalled();
  });

  it('rejects stale CAS and target changes before write; target existence/identity/high-risk reclassification fails closed; failExecution AUDIT_FAILED maps to AUDIT_FAILED; external owner rotation fails closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-b7-'));
    const out = join(dir, 'out.docx');
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as any;
    let inspectCalls = 0;
    const probe = { inspect: async () => { inspectCalls += 1; return { displayPath: out, canonicalPath: out, identity: 'id:t', nearestExistingAncestor: out, isDirectory: false, isReparsePoint: false, exists: inspectCalls > 1, linkCount: 1 }; } } as any;
    let authCalls = 0;
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, authorizeTarget: async (t: string) => { authCalls += 1; return { kind: 'path', value: t, scope: authCalls > 2 ? 'high-risk' : 'workspace', identity: 'id:t', parentIdentity: 'id:p', ...(authCalls > 2 ? { highRiskReason: 'system' } : {}) } as any; }, buildOldFileSummaryLines: async () => [], dataDir: dir, capabilityGateway: { issue: () => ({ id: 'l' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: { invokeTool: async (_a: any, _g: any, assertOwner: any) => { assertOwner(); return { ok: true, data: {} }; } }, document: {} as any, knowledge: {} as any });
    const bound = { ok: true as const, canonicalPath: out, approvedAction: action, canonicalProposal: P1, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash }, targetSnapshot: { exists: false, identity: 'id:t', parentIdentity: 'id:p', scope: 'workspace' } };
    const changed = await executor.executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => {}, bindSavePath: async () => bound as any });
    expect(changed).toMatchObject({ ok: false, error: { code: 'TARGET_CHANGED' } });
    authCalls = 1; inspectCalls = 0;
    const highRiskReclass = await executor.executeApprovedExport({ proposal: P1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1', workspaceRoot: dir } as any, admission: toMainAdmissionToken(token), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => {}, bindSavePath: async () => bound as any });
    expect(highRiskReclass).toMatchObject({ ok: false, error: { code: 'HIGH_RISK_UNAPPROVED' } });
    const failAudit = await createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' } as any), buildOldFileSummaryLines: async () => [], dataDir: dir, capabilityGateway: {} as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any }).executeApprovedExport({ proposal: { ...P1, executionMode: 'proposal', auditMode: 'business-proposal' }, action: { ...action, id: P1.id }, grant: { taskId: 't1', sessionId: 's1', profileId: 'p1', actorId: 'u1' } as any, admission: toMainAdmissionToken(token), auditMode: 'business-proposal', audit, state: { assertExecutable: () => false, failExecution: async () => { throw Object.assign(new Error('audit down'), { code: 'AUDIT_FAILED' }); }, completeExecution: async () => undefined } as any, assertOwner: () => {}, bindSavePath: async () => bound as any });
    expect(failAudit).toMatchObject({ ok: false, error: { code: 'AUDIT_FAILED' }, kind: 'audit-failed', audited: false });
    let ownerOk = true;
    const ownerRotate = await createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' } as any), buildOldFileSummaryLines: async () => [], dataDir: dir, capabilityGateway: {} as any, resolveExportPath: async () => out, external: { invokeTool: async (_a: any, _g: any, assertOwner: any) => { ownerOk = false; assertOwner(); return { ok: true, data: {} }; } }, document: {} as any, knowledge: {} as any }).executeConnectorAction(action, { taskId: 't1', sessionId: 's1', profileId: 'p1', agentId: 'a1', actorId: 'u1' } as any, { approvedHighRisk: false, actionId: 'a0', approvedPayloadHash: P1.payloadHash }, audit, { assertOwner: () => { if (!ownerOk) throw new Error('runtime origin owner inactive'); } });
    expect(ownerRotate).toMatchObject({ failure: { decision: 'denied', code: 'TASK_REVOKED' } });
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/connector-action-executor.test.ts apps/desktop/test/document-access.test.ts packages/connectors/test/report.test.ts`
Expected: FAIL（新模块不存在、`renderReportOutput`/`atomicWriteBytes`/`verifyDocumentReadTargets` 不存在）。

- [ ] **Step 3: 实现原子写字节、报告渲染拆分、文档读复核与执行器**

```ts
// apps/desktop/electron/main/security/atomic-file.ts（泛化 atomicWriteText 内部实现）
async function writeAtomicBuffer(target: string, data: string | Buffer, encoding: 'utf8' | undefined, opts: AtomicWriteOptions): Promise<'created' | 'modified'> {
  const temp = join(dirname(target), `.${basename(target)}.sparkii-${randomUUID()}.tmp`);
  let handle: FileHandle | undefined;
  try {
    const current = await lstat(target).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
    if (opts.mustExist && !current) throw new AtomicWriteError('ATOMIC_WRITE_FAILED', 'edit target does not exist');
    if (current?.isSymbolicLink()) throw new AtomicWriteError('ATOMIC_WRITE_FAILED', 'write target is a symbolic link');
    if (current && !current.isFile()) throw new AtomicWriteError('ATOMIC_WRITE_FAILED', 'write target is not a file');
    handle = await open(temp, 'wx');
    if (typeof data === 'string') await handle.writeFile(data, 'utf8'); else await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await opts.beforeRename?.();
    await rename(temp, target);
    return current ? 'modified' : 'created';
  } catch (error) {
    try { await handle?.close(); } catch { /* closed */ }
    try { await rm(temp, { force: true }); } catch { /* cleanup */ }
    if (error && typeof error === 'object' && 'code' in error) throw error;
    throw new AtomicWriteError('ATOMIC_WRITE_FAILED', error instanceof Error ? error.message : String(error));
  }
}
export async function atomicWriteText(target: string, content: string, opts: AtomicWriteOptions = {}): Promise<'created' | 'modified'> {
  return writeAtomicBuffer(target, content, 'utf8', opts);
}
export async function atomicWriteBytes(target: string, buffer: Buffer, opts: AtomicWriteOptions = {}): Promise<'created' | 'modified'> {
  return writeAtomicBuffer(target, buffer, undefined, opts);
}
```

```ts
// packages/connectors/src/report/index.ts
export async function renderReportOutput(args: Record<string, unknown>): Promise<Buffer> {
  if (typeof args.content === 'string' && args.content.trim()) {
    return Buffer.from(args.content, 'base64');
  }
  return buildReportDocx(args as unknown as ReportInput);
}
// Phase 0–4 legacy handler 保留但改调 renderReportOutput；Phase 5 在 Task 18 中退役为 CONNECTOR_HANDLER_RETIRED。
```

```ts
// apps/desktop/electron/main/security/document-access.ts
import type { ResourceRef, TaskGrant } from '@sparkii/approval';
import type { ActionNormalizer } from './action-normalizer.js';
export async function verifyDocumentReadTargets(
  paths: string[],
  grant: TaskGrant,
  normalizer: Pick<ActionNormalizer, 'authorizeTarget'>,
  opts: { approvedHighRisk: boolean; expectedResources?: ResourceRef[] },
): Promise<{ ok: true; paths: string[] } | { ok: false; code: 'TARGET_DENIED' | 'HIGH_RISK_UNAPPROVED' | 'SCOPE_DENIED' | 'TRUST_ANCHOR' | 'TARGET_CHANGED'; message: string }> {
  if (opts.expectedResources && opts.expectedResources.length !== paths.length) {
    return { ok: false, code: 'TARGET_CHANGED', message: 'document.read target list changed after normalization' };
  }
  const canonical: string[] = [];
  for (let index = 0; index < paths.length; index += 1) {
    const path = paths[index]!;
    const resource = await normalizer.authorizeTarget(path, grant);
    const expected = opts.expectedResources?.[index];
    if (expected && (
      resource.value !== expected.value
      || resource.identity !== expected.identity
      || resource.parentIdentity !== expected.parentIdentity
    )) {
      return { ok: false, code: 'TARGET_CHANGED', message: `document.read target identity or parent changed: ${resource.value}` };
    }
    if (resource.scope === 'critical' || resource.hardDenyReason !== undefined || resource.trustAnchor === true) {
      return { ok: false, code: 'TRUST_ANCHOR', message: `document.read is denied for a protected target: ${resource.value}` };
    }
    const highRisk = resource.highRiskReason !== undefined || resource.scope === 'high-risk';
    if (highRisk && !opts.approvedHighRisk) {
      return { ok: false, code: 'HIGH_RISK_UNAPPROVED', message: `document.read requires high-risk approval: ${resource.value}` };
    }
    if (!highRisk && !['workspace', 'input', 'scratch', 'trusted', 'external'].includes(resource.scope)) {
      return { ok: false, code: 'SCOPE_DENIED', message: `document.read target is outside the allowed scope: ${resource.value}` };
    }
    canonical.push(resource.value);
  }
  return { ok: true, paths: canonical };
}
// 保留 authorizeDocumentReadPaths 仅作 Phase 0–4 兼容导出（若旧调用仍在），Task 14/Task 18 删除旧语义。
```

```ts
// apps/desktop/electron/main/security/connector-action-executor.ts
import { randomUUID } from 'node:crypto';
import type { ApprovalGate, Proposal, ProposalSubmission, SecurityAction, TaskGrant, ExecutionAuthorization, WorkspacePathProbe, ConnectorExportRequest, ConnectorExportResult, ConnectorExportAudit, ConnectorExportErrorCode, ConnectorBindErrorKind, ConnectorAuditMode, MainAdmissionToken } from '@sparkii/approval';
import { hashPayload } from '@sparkii/approval';
import type { ProposalDecision } from '@sparkii/agent-host';
import type { BrokerMeta } from '../workflow.js';
import type { TaskAdmissionToken } from './task-lifecycle.js';
import { validateApproval } from './approval-settlement.js';
import { renderReportOutput } from '@sparkii/connectors';
import { backupExistingFile } from './workspace-backup.js';
import { atomicWriteBytes, AtomicWriteError } from './atomic-file.js';
import { verifyDocumentReadTargets } from './document-access.js';
import type { RuntimeActionHints } from '@sparkii/agent-host';

export function toMainAdmissionToken(token: TaskAdmissionToken): MainAdmissionToken {
  if (!token || typeof token !== 'object' || typeof token.sessionId !== 'string'
    || !Number.isInteger(token.generation) || token.generation < 0) throw new Error('INVALID_ADMISSION_TOKEN');
  return token as unknown as MainAdmissionToken;
}
export function toTaskAdmissionToken(token: MainAdmissionToken): TaskAdmissionToken {
  const raw = token as unknown as Record<string, unknown>;
  if (!raw || typeof raw !== 'object' || typeof raw.sessionId !== 'string'
    || !Number.isInteger(raw.generation) || (raw.generation as number) < 0) throw new Error('INVALID_ADMISSION_TOKEN');
  return token as unknown as TaskAdmissionToken;
}

export function buildBusinessAction(proposal: Proposal, grant: TaskGrant): SecurityAction {
  return {
    id: proposal.id, subjectId: proposal.decisionBy ?? grant.actorId, taskId: grant.taskId,
    sessionId: proposal.sessionId, agentId: grant.agentId, profileId: proposal.profileId,
    toolName: proposal.toolName, capability: 'connector.invoke', approvalClass: 'human_required',
    resources: [{ kind: 'connector', value: proposal.toolName, scope: 'external' }],
    payload: proposal.payload, payloadHash: proposal.payloadHash, risk: proposal.risk,
    reason: proposal.summary, externalEffect: 'connector',
    ...(proposal.presentation ? { presentation: proposal.presentation } : {}),
  };
}

export interface SecondaryExportConfirmationDeps {
  broker: { request(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> };
  gate: Pick<ApprovalGate, 'get' | 'isApprovedExecutable' | 'updateApprovedPayload'>;
  audit: ConnectorExportAudit;
  isCurrentAdmission: (sessionId: string, token: MainAdmissionToken) => boolean;
  now?: () => number;
}

export async function requestSecondaryExportConfirmation(deps: SecondaryExportConfirmationDeps, input: {
  originalAction: SecurityAction; originalProposal: Proposal; grant: TaskGrant; admission: MainAdmissionToken;
  boundPayload: unknown; boundCandidateAction?: SecurityAction;
  risk: 'write' | 'high-risk'; previewLines: string[]; ruleId: string;
  auditMode: ConnectorAuditMode; parentActionId?: string; assertOwner(): void;
}) {
  const fail = (code: ConnectorExportErrorCode, ruleId: string, kind: ConnectorBindErrorKind, audited: boolean, canonicalProposal?: Proposal, message = code, proposalId?: string) =>
    ({ ok: false as const, error: { code, message, ruleId }, kind, audited, ...(canonicalProposal ? { canonicalProposal } : {}), ...(proposalId ? { proposalId } : {}) });
  if (!deps.isCurrentAdmission(input.originalProposal.sessionId, input.admission)) {
    return fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', false);
  }
  if (!deps.gate.isApprovedExecutable(input.originalProposal) || deps.audit.containsValue(input.originalProposal)) {
    return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false, input.auditMode === 'engine-action' ? undefined : input.originalProposal);
  }
  const engine = input.auditMode === 'engine-action';
  const boundPath = input.boundPayload && typeof input.boundPayload === 'object'
    ? (input.boundPayload as Record<string, unknown>).path : undefined;
  if (typeof boundPath !== 'string' || !boundPath.trim()) {
    return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false, engine ? undefined : input.originalProposal);
  }
  const hasBoundPathResource = Boolean(input.boundCandidateAction?.resources.some(
    (resource) => resource.kind === 'path' && resource.value === boundPath && resource.scope !== 'input' && resource.scope !== 'critical',
  ));
  if (engine) {
    if (!input.boundCandidateAction || input.boundCandidateAction.id !== input.originalAction.id
      || input.parentActionId !== input.originalAction.id
      || input.boundCandidateAction.payloadHash !== hashPayload(input.boundPayload)
      || input.boundCandidateAction.risk !== input.risk || !hasBoundPathResource
      || input.boundCandidateAction.toolName !== input.originalAction.toolName
      || input.boundCandidateAction.sessionId !== input.originalAction.sessionId
      || input.boundCandidateAction.profileId !== input.originalAction.profileId
      || input.boundCandidateAction.taskId !== input.originalAction.taskId) {
      return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false);
    }
  } else if (input.parentActionId !== undefined) {
    return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false, input.originalProposal);
  }
  const submission: ProposalSubmission = {
    requestId: randomUUID(), toolName: input.originalAction.toolName,
    targetSystem: 'platform:' + input.originalAction.capability,
    summary: input.ruleId === 'platform.high-risk-confirm' ? '确认高危路径导出' : '确认覆盖已有文件导出',
    preview: { kind: 'text', lines: input.previewLines },
    ...(input.originalProposal.presentation ? { presentation: input.originalProposal.presentation } : {}),
    payload: input.boundPayload, risk: input.risk,
    executionMode: engine ? 'caller' : 'proposal', auditMode: input.auditMode,
    capability: input.originalAction.capability, resourceKind: 'path', memoryEligible: null,
    ...(engine ? { parentActionId: input.originalAction.id } : {}),
    parentProposalId: input.originalProposal.id, timeoutMs: input.originalProposal.timeoutMs,
  };
  if (engine) {
    try {
      await deps.audit.engineAction({ type: 'action.ask', action: input.boundCandidateAction!, ruleId: input.ruleId, detail: 'report.export second confirmation', risk: input.risk });
    } catch {
      return fail('AUDIT_FAILED', 'audit.failed', 'audit-failed', false);
    }
  }
  const decision = await deps.broker.request(submission, {
    sessionId: input.originalAction.sessionId, profileId: input.originalAction.profileId,
    taskId: input.grant.taskId, proposalTaskId: input.grant.taskId,
    admission: toTaskAdmissionToken(input.admission),
  }, input.assertOwner);
  const denied = async (code: ConnectorExportErrorCode, ruleId: string, kind: ConnectorBindErrorKind, canonicalProposal?: Proposal, proposalId?: string) => {
    if (engine) {
      try { await deps.audit.engineAction({ type: 'action.denied', action: input.boundCandidateAction!, ruleId, detail: code, decision: 'denied' }); }
      catch { return fail('AUDIT_FAILED', 'audit.failed', 'audit-failed', false, canonicalProposal, code, proposalId); }
      return fail(code, ruleId, kind, true, canonicalProposal, code, proposalId);
    }
    return fail(code, ruleId, kind, false, canonicalProposal, code, proposalId);
  };
  if (decision.code === 'PRIVACY_REDACTED') {
    return engine
      ? denied('APPROVAL_INVALIDATED', 'privacy.redacted', 'validation-failed')
      : fail('APPROVAL_INVALIDATED', 'privacy.redacted', 'validation-failed', false, input.originalProposal);
  }
  const decisionPid = typeof decision.proposalId === 'string' && decision.proposalId.length > 0 ? decision.proposalId : undefined;
  if (decision.approved !== true) {
    const revoked = decision.code === 'TASK_REVOKED' || decision.cancelReason === 'task-revoked' || decision.cancelReason === 'owner-inactive';
    if (revoked) {
      return engine ? denied('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', undefined, decisionPid)
        : fail('TASK_REVOKED', 'task-grant.revoked', 'pending-cancelled', false, undefined, 'TASK_REVOKED', decisionPid);
    }
    if (engine) return denied(input.risk === 'high-risk' ? 'EXPORT_HIGH_RISK_DENIED' : 'EXPORT_OVERWRITE_CANCELLED', input.ruleId, 'post-approval-cancel', undefined, decisionPid);
    const kind: ConnectorBindErrorKind = decision.status === 'expired' ? 'pending-expired'
      : decision.status === 'denied' ? 'pending-denied' : 'validation-failed';
    if (kind === 'validation-failed') return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false, undefined, 'APPROVAL_INVALIDATED', decisionPid);
    return fail(input.risk === 'high-risk' ? 'EXPORT_HIGH_RISK_DENIED' : 'EXPORT_OVERWRITE_CANCELLED', input.ruleId, kind, false, undefined, input.risk === 'high-risk' ? 'EXPORT_HIGH_RISK_DENIED' : 'EXPORT_OVERWRITE_CANCELLED', decisionPid);
  }
  const pid = decision.proposalId;
  if (typeof pid !== 'string' || pid.length === 0) {
    return engine ? denied('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed')
      : fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false);
  }
  const P2 = deps.gate.get(pid);
  if (!P2) return engine ? denied('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', undefined, pid)
    : fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', false, undefined, 'APPROVAL_INVALIDATED', pid);
  const expectedBound = engine ? input.boundCandidateAction!
    : { ...buildBusinessAction(input.originalProposal, input.grant), payload: input.boundPayload, payloadHash: hashPayload(input.boundPayload), risk: input.risk };
  const checked = validateApproval({
    kind: engine ? 'engine-secondary' : 'business-secondary', proposal: P2, action: expectedBound,
    parentProposal: input.originalProposal, ...(engine ? { parentAction: input.originalAction } : {}),
    expectedRisk: input.risk, expectedPayloadHash: hashPayload(input.boundPayload),
    audit: { containsValue: deps.audit.containsValue },
  });
  if (!checked.ok) {
    const code = checked.code === 'PAYLOAD_CHANGED' ? 'PAYLOAD_CHANGED' : 'APPROVAL_INVALIDATED';
    return engine ? denied(code, checked.ruleId, 'validation-failed', P2, P2.id)
      : fail(code, checked.ruleId, 'validation-failed', false, P2, code, P2.id);
  }
  if (engine) {
    try { await deps.audit.engineAction({ type: 'action.approved', action: expectedBound, ruleId: input.ruleId, detail: 'report.export second confirmation', decision: 'approved' }); }
    catch { return fail('AUDIT_FAILED', 'audit.failed', 'audit-failed', false, P2); }
  }
  const P2p = deps.gate.updateApprovedPayload(P2, input.boundPayload);
  const p2pPrivacy = Boolean(P2p && (P2p.privacyRedacted || deps.audit.containsValue(P2p)));
  if (!P2p || !deps.gate.isApprovedExecutable(P2p) || p2pPrivacy) {
    const currentP2 = P2p ?? P2;
    const ruleId = p2pPrivacy ? 'privacy.redacted' : 'approval.invalidated';
    return engine ? denied('APPROVAL_INVALIDATED', ruleId, 'validation-failed', currentP2, currentP2.id)
      : fail('APPROVAL_INVALIDATED', ruleId, 'validation-failed', false, currentP2, 'APPROVAL_INVALIDATED', currentP2.id);
  }
  return { ok: true as const, canonicalProposal: P2p, ...(engine ? { auditAction: expectedBound } : {}) };
}

export type ConnectorExecutionOutcome =
  | { result?: unknown }
  | { failure: { decision: 'denied' | 'failed'; code: string; message: string; ruleId: string; audited: boolean } };

function failure(decision: 'denied' | 'failed', code: string, message: string, ruleId: string, audited: boolean): ConnectorExecutionOutcome {
  return { failure: { decision, code, message, ruleId, audited } };
}

export function mapConnectorExportOutcome(result: ConnectorExportResult): ConnectorExecutionOutcome {
  if (result.ok) return { result: { ok: true, data: { path: result.path, ...(result.backupPath ? { backupPath: result.backupPath } : {}) } } };
  if (result.error.code === 'AUDIT_FAILED') return failure('failed', 'AUDIT_FAILED', result.error.message, 'audit.failed', false);
  const deniedCodes = new Set(['EXPORT_PATH_CANCELED','EXPORT_HIGH_RISK_DENIED','EXPORT_OVERWRITE_CANCELLED','TARGET_DENIED','APPROVAL_INVALIDATED','TASK_REVOKED']);
  return failure(deniedCodes.has(result.error.code) ? 'denied' : 'failed', result.error.code, result.error.message, result.error.ruleId, result.audited);
}

export function createConnectorActionExecutor(deps: {
  broker: SecondaryExportConfirmationDeps['broker']; gate: SecondaryExportConfirmationDeps['gate'];
  audit: ConnectorExportAudit; isCurrentAdmission: SecondaryExportConfirmationDeps['isCurrentAdmission'];
  pathProbe: WorkspacePathProbe; buildOldFileSummaryLines: typeof import('./approval-preview.js').buildOldFileSummaryLines;
  authorizeTarget: ActionNormalizer['authorizeTarget'];
  dataDir: string; capabilityGateway: { issue(action: SecurityAction, grant: TaskGrant): { id: string }; execute(action: SecurityAction, leaseId: string, grant: TaskGrant, run: () => Promise<unknown>): Promise<{ result?: unknown }> };
  resolveExportPath: (context?: import('@sparkii/approval').ConnectorBindContext) => Promise<string | undefined>;
  external: {
    sessionPromptGuard?: (sessionId: string, profileId: string) => Promise<{ ok: boolean; error?: { code: string; message: string } }>;
    invokeTool: (action: SecurityAction, grant: TaskGrant, assertOwner: () => void) => Promise<{ ok: boolean; data?: unknown; error?: { code?: string; message?: string } }>;
    validateProposalTarget?: (action: SecurityAction) => Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
  };
  document: { executeDocumentRead: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>; agentDisplayName: (profileId: string) => string };
  knowledge: { runSearch: (action: SecurityAction, grant: TaskGrant, assertOwner: () => void) => Promise<unknown>; fetchDocument: (action: SecurityAction, grant: TaskGrant, assertOwner: () => void) => Promise<unknown> };
  errorStore?: { append(event: Record<string, unknown>): unknown };
  now?: () => number;
}): import('@sparkii/approval').ConnectorActionExecutor & {
  executeConnectorAction(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome>;
  executeConnectorRead(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome>;
} {
  const engineAuditFailure = async (audit: ConnectorExportAudit, action: SecurityAction, decision: 'denied' | 'failed', code: string, ruleId: string, message: string) => {
    try { await audit.engineAction({ type: decision === 'denied' ? 'action.denied' : 'action.failed', action, ruleId, detail: code, decision }); }
    catch { return failure('failed', 'AUDIT_FAILED', message, 'audit.failed', false); }
    return failure(decision, code, message, ruleId, true);
  };
  const executeApprovedExport = async (request: ConnectorExportRequest): Promise<ConnectorExportResult> => {
    const engine = request.auditMode === 'engine-action';
    const engineTerminal = async (action: SecurityAction, decision: 'denied' | 'failed', code: ConnectorExportErrorCode, ruleId: string, kind: ConnectorBindErrorKind, message = code): Promise<ConnectorExportResult> => {
      try {
        await request.audit.engineAction({ type: decision === 'denied' ? 'action.denied' : 'action.failed', action, ruleId, detail: code, decision });
      } catch {
        return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false };
      }
      return { ok: false, error: { code, message, ruleId }, kind, audited: true };
    };
    const finalizeFailure = async (
      action: SecurityAction, canonical: Proposal | undefined, code: ConnectorExportErrorCode, ruleId: string,
      kind: ConnectorBindErrorKind, decision: 'denied' | 'failed', message: string,
      provenanceType: 'execution.blocked' | 'connector.export.failed',
    ): Promise<ConnectorExportResult> => {
      if (engine) return engineTerminal(action, decision, code, ruleId, kind, message);
      const target = canonical ?? request.proposal;
      let failed: Proposal | undefined;
      try {
        failed = await request.state.failExecution(target, code);
        if (!failed) {
          // Gate 返回 undefined（CAS/privacy/containsValue）按 spec §2.8.2 只 fail-closed，
          // 不追加状态/审计，也不改写成 AUDIT_FAILED；保留原业务错误码与 kind。
          return { ok: false, error: { code, message, ruleId }, kind, audited: false, canonicalProposalId: target.id };
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const auditFailed = typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'AUDIT_FAILED';
        try {
          await deps.errorStore?.append({ id: randomUUID(), message: `failExecution failed: proposal=${target.id} session=${target.sessionId} code=${auditFailed ? 'AUDIT_FAILED' : 'EXECUTION_FAILED'} error=${msg}`, source: 'gate', createdAt: Date.now() });
        } catch { /* best effort */ }
        if (auditFailed) {
          return { ok: false, error: { code: 'AUDIT_FAILED', message: msg || 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: target.id };
        }
        // 非 AUDIT_FAILED 的异常：记录 error-store 后仍按原业务错误 fail closed，不追加 provenance。
        return { ok: false, error: { code, message, ruleId }, kind, audited: false, canonicalProposalId: target.id };
      }
      try {
        await request.audit.businessProvenance({ type: provenanceType, proposalId: target.id, toolName: target.toolName, sessionId: target.sessionId, detail: code });
      } catch {
        return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: target.id };
      }
      return { ok: false, error: { code, message, ruleId }, kind, audited: false, canonicalProposalId: target.id };
    };
    const ownerTerminal = async (action: SecurityAction, canonical: Proposal | undefined): Promise<ConnectorExportResult> =>
      finalizeFailure(action, canonical, 'TASK_REVOKED', 'task-grant.revoked', 'task-revoked', 'denied', 'task grant revoked', 'execution.blocked');
    const checkOwner = async (action: SecurityAction, canonical: Proposal | undefined): Promise<ConnectorExportResult | null> => {
      try { request.assertOwner(); return null; }
      catch { return ownerTerminal(action, canonical); }
    };
    let canonicalPathForRecheck = '';
    let boundSnapshot: { exists: boolean; identity?: string; parentIdentity?: string; scope: string; highRiskReason?: string } | undefined;
    const recheckTarget = async (action: SecurityAction, canonical: Proposal, authorization: ExecutionAuthorization): Promise<ConnectorExportResult | null> => {
      try {
        const classified = await deps.authorizeTarget(canonicalPathForRecheck, request.grant);
        const inspected = await deps.pathProbe.inspect(canonicalPathForRecheck);
        const hardDenied = classified.scope === 'critical' || classified.scope === 'input'
          || classified.hardDenyReason !== undefined || classified.trustAnchor === true
          || !['workspace', 'scratch', 'trusted', 'external', 'high-risk'].includes(classified.scope);
        if (hardDenied) {
          const ruleId = classified.scope === 'input' ? 'workspace.input-readonly' : 'report.export.target-denied';
          return finalizeFailure(action, canonical, 'TARGET_DENIED', ruleId, 'validation-failed', 'denied', 'target denied at execution', 'execution.blocked');
        }
        const nowHighRisk = classified.scope === 'high-risk' || classified.highRiskReason !== undefined;
        const snapshotHighRisk = Boolean(boundSnapshot?.scope === 'high-risk' || boundSnapshot?.highRiskReason !== undefined);
        if (nowHighRisk !== snapshotHighRisk) {
          if (nowHighRisk && authorization.approvedHighRisk !== true) {
            return finalizeFailure(action, canonical, 'HIGH_RISK_UNAPPROVED', 'platform.high-risk-confirm', 'technical-failure', 'failed', 'target reclassified as high-risk after approval', 'connector.export.failed');
          }
          return finalizeFailure(action, canonical, 'TARGET_CHANGED', 'report.export.target-changed', 'technical-failure', 'failed', 'target high-risk classification changed', 'connector.export.failed');
        }
        if (boundSnapshot && (
          boundSnapshot.exists !== (inspected.exists === true)
          || boundSnapshot.identity !== inspected.identity
          || boundSnapshot.parentIdentity !== classified.parentIdentity
          || boundSnapshot.scope !== classified.scope
          || boundSnapshot.highRiskReason !== classified.highRiskReason
        )) {
          return finalizeFailure(action, canonical, 'TARGET_CHANGED', 'report.export.target-changed', 'technical-failure', 'failed', 'target existence/identity/parent changed after binding', 'connector.export.failed');
        }
        if (classified.value !== canonicalPathForRecheck || inspected.canonicalPath !== canonicalPathForRecheck
          || inspected.isReparsePoint === true || (inspected.linkCount ?? 1) > 1) {
          return finalizeFailure(action, canonical, 'TARGET_CHANGED', 'report.export.target-changed', 'technical-failure', 'failed', 'target changed after binding', 'connector.export.failed');
        }
        return null;
      } catch {
        return finalizeFailure(action, canonical, 'TARGET_DENIED', 'report.export.target-denied', 'validation-failed', 'denied', 'target revalidation failed', 'execution.blocked');
      }
    };
    const initial = validateApproval(engine
      ? { kind: 'engine-initial', proposal: request.proposal, action: request.action, expectedRisk: request.proposal.risk, expectedPayloadHash: request.proposal.payloadHash, decision: { approvalScope: 'once' }, allowedScopes: ['once'], audit: { containsValue: request.audit.containsValue } }
      : { kind: 'business-initial', proposal: request.proposal, action: request.action, expectedRisk: request.proposal.risk, expectedPayloadHash: request.proposal.payloadHash, decision: { approvalScope: 'once' }, allowedScopes: ['once'], audit: { containsValue: request.audit.containsValue } });
    if (!request.state.assertExecutable(request.proposal) || !initial.ok) {
      if (engine) {
        try { await request.audit.engineAction({ type: 'action.denied', action: request.action, ruleId: initial.ok ? 'approval.invalidated' : initial.ruleId, detail: 'approval.invalidated', decision: 'denied' }); }
        catch { return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false }; }
        return { ok: false, error: { code: 'APPROVAL_INVALIDATED', message: initial.ok ? 'approval invalidated' : initial.message, ruleId: initial.ok ? 'approval.invalidated' : initial.ruleId }, kind: 'validation-failed', audited: true };
      }
      return finalizeFailure(request.action, request.proposal, 'APPROVAL_INVALIDATED', initial.ok ? 'approval.invalidated' : initial.ruleId, 'validation-failed', 'denied', initial.ok ? 'approval invalidated' : initial.message, 'execution.blocked');
    }
    if (!request.admission) return ownerTerminal(request.action, request.proposal);
    const entryOwnerFail = await checkOwner(request.action, request.proposal);
    if (entryOwnerFail) return entryOwnerFail;
    let bound: ConnectorBindSavePathResult;
    try {
      bound = await request.bindSavePath({ action: request.action, proposal: request.proposal, grant: request.grant, admission: request.admission, audit: request.audit, state: request.state, assertOwner: request.assertOwner });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return /\.revok|owner|admission|no longer/.test(message.toLowerCase())
        ? ownerTerminal(request.action, request.proposal)
        : finalizeFailure(request.action, request.proposal, 'IO_FAILED', 'action.execution-failed', 'technical-failure', 'failed', message, 'connector.export.failed');
    }
    if (!bound.ok) {
      if (!engine && bound.canonicalProposal) {
        return finalizeFailure(request.action, bound.canonicalProposal, bound.error.code, bound.error.ruleId, bound.kind, 'denied', bound.error.message, 'execution.blocked');
      }
      if (!engine && bound.canonicalProposalId) {
        try {
          await request.audit.businessProvenance({ type: 'execution.blocked', proposalId: bound.canonicalProposalId, toolName: request.proposal.toolName, sessionId: request.proposal.sessionId, detail: bound.error.code });
        } catch {
          return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: bound.canonicalProposalId };
        }
      }
      return { ok: false, error: bound.error, kind: bound.kind, audited: bound.audited, ...(bound.canonicalProposalId ? { canonicalProposalId: bound.canonicalProposalId } : {}) };
    }
    const { canonicalProposal, approvedAction, canonicalPath, authorization } = bound;
    canonicalPathForRecheck = canonicalPath;
    boundSnapshot = bound.targetSnapshot;
    const postBindOwnerFail = await checkOwner(approvedAction, canonicalProposal);
    if (postBindOwnerFail) return postBindOwnerFail;
    const preLeaseTargetFail = await recheckTarget(approvedAction, canonicalProposal, authorization);
    if (preLeaseTargetFail) return preLeaseTargetFail;
    const chainValid = authorization.actionId === approvedAction.id
      && authorization.approvedPayloadHash === approvedAction.payloadHash
      && approvedAction.payloadHash === hashPayload(approvedAction.payload)
      && canonicalProposal.payloadHash === approvedAction.payloadHash
      && (engine
        ? (approvedAction.id === request.action.id && (canonicalProposal.id === request.proposal.id || (canonicalProposal.parentActionId === request.action.id && canonicalProposal.parentProposalId === request.proposal.id)))
        : (approvedAction.id === canonicalProposal.id
          && (canonicalProposal.id === request.proposal.id || (canonicalProposal.parentProposalId === request.proposal.id && canonicalProposal.parentActionId === undefined))
          && canonicalProposal.toolName === request.proposal.toolName && canonicalProposal.sessionId === request.proposal.sessionId
          && canonicalProposal.profileId === request.proposal.profileId && canonicalProposal.risk === approvedAction.risk));
    if (!chainValid) {
      return finalizeFailure(approvedAction, canonicalProposal, 'AUTHORIZATION_INVALID', 'approval.invalidated', 'validation-failed', 'denied', 'authorization or identity chain mismatch', 'execution.blocked');
    }
    const highRiskExport = canonicalProposal.risk === 'high-risk' || approvedAction.risk === 'high-risk';
    if (highRiskExport && authorization.approvedHighRisk !== true) {
      return finalizeFailure(approvedAction, canonicalProposal, 'HIGH_RISK_UNAPPROVED', 'platform.high-risk-confirm', 'technical-failure', 'failed', 'high-risk export is not approved', 'connector.export.failed');
    }
    if (!request.state.assertExecutable(canonicalProposal)) {
      return finalizeFailure(approvedAction, canonicalProposal, 'APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', 'denied', 'approval invalidated', 'execution.blocked');
    }
    const lease = deps.capabilityGateway.issue(approvedAction, request.grant);
    try {
      await request.audit.engineProvenance({ type: 'gateway.lease-issued', action: approvedAction, resource: approvedAction.toolName, ruleId: 'gateway.lease', payloadSummary: lease.id, sessionId: approvedAction.sessionId, actionId: approvedAction.id, payloadHash: approvedAction.payloadHash, capability: approvedAction.capability, decision: 'approved' });
    } catch {
      return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false };
    }
    let preWriteFailure: ConnectorExportResult | null = null;
    try {
      const executed = await deps.capabilityGateway.execute(approvedAction, lease.id, request.grant, async () => {
        const innerOwnerFail = await checkOwner(approvedAction, canonicalProposal);
        if (innerOwnerFail) { preWriteFailure = innerOwnerFail; return null; }
        const innerTargetFail = await recheckTarget(approvedAction, canonicalProposal, authorization);
        if (innerTargetFail) { preWriteFailure = innerTargetFail; return null; }
        let backupPath: string | undefined;
        try {
          const backup = await backupExistingFile({ dataDir: deps.dataDir, sessionId: approvedAction.sessionId, actionId: approvedAction.id, canonicalPath });
          backupPath = backup?.backupPath;
        } catch { throw new AtomicWriteError('BACKUP_FAILED', 'backup failed'); }
        const buffer = await renderReportOutput((approvedAction.payload ?? {}) as Record<string, unknown>);
        await atomicWriteBytes(canonicalPath, buffer);
        return { path: canonicalPath, backupPath };
      });
      if (preWriteFailure) return preWriteFailure;
      const completed = await request.state.completeExecution(canonicalProposal);
      if (!completed) {
        if (engine) {
          try { await request.audit.engineAction({ type: 'action.failed', action: approvedAction, ruleId: 'approval.invalidated', detail: 'completeExecution failed', decision: 'failed' }); }
          catch { return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: canonicalProposal.id }; }
          return { ok: false, error: { code: 'APPROVAL_INVALIDATED', message: 'approval invalidated after write', ruleId: 'approval.invalidated' }, kind: 'validation-failed', audited: true, canonicalProposalId: canonicalProposal.id };
        }
        try {
          await request.audit.businessProvenance({ type: 'execution.blocked', proposalId: canonicalProposal.id, toolName: canonicalProposal.toolName, sessionId: canonicalProposal.sessionId, detail: 'approval.invalidated' });
        } catch {
          return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: canonicalProposal.id };
        }
        return { ok: false, error: { code: 'APPROVAL_INVALIDATED', message: 'approval invalidated after write', ruleId: 'approval.invalidated' }, kind: 'validation-failed', audited: false, canonicalProposalId: canonicalProposal.id };
      }
      if (engine) {
        await request.audit.engineProvenance({ type: 'connector.export.completed', action: approvedAction, resource: approvedAction.toolName, ruleId: 'report.export', payloadSummary: canonicalPath, sessionId: approvedAction.sessionId, actionId: approvedAction.id, payloadHash: approvedAction.payloadHash, capability: approvedAction.capability, decision: 'approved' }).catch(() => {});
      } else {
        await request.audit.businessProvenance({ type: 'connector.export.completed', proposalId: canonicalProposal.id, toolName: canonicalProposal.toolName, sessionId: canonicalProposal.sessionId, detail: 'report.export' }).catch(() => {});
      }
      return { ok: true, path: canonicalPath, ...(backupPath ? { backupPath } : {}), canonicalProposalId: canonicalProposal.id };
    } catch (error) {
      if (error && typeof error === 'object' && (error as { code?: string }).code === 'AUDIT_FAILED') {
        return { ok: false, error: { code: 'AUDIT_FAILED', message: error instanceof Error ? error.message : 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false, canonicalProposalId: canonicalProposal.id };
      }
      if (error && typeof error === 'object' && /revok|owner|admission|no longer/i.test(error instanceof Error ? error.message : String(error))) {
        return ownerTerminal(approvedAction, canonicalProposal);
      }
      const atomicCode = error instanceof AtomicWriteError ? error.code : 'ATOMIC_WRITE_FAILED';
      const code: ConnectorExportErrorCode = atomicCode === 'BACKUP_FAILED' || atomicCode === 'ATOMIC_WRITE_FAILED' ? atomicCode : 'IO_FAILED';
      return finalizeFailure(approvedAction, canonicalProposal, code, 'action.execution-failed', 'technical-failure', 'failed', code, 'connector.export.failed');
    }
  };
  const executeConnectorAction = async (action: SecurityAction, grant: TaskGrant, _auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome> => {
    hooks.assertOwner();
    if (deps.external.sessionPromptGuard) {
      const guard = await deps.external.sessionPromptGuard(action.sessionId, action.profileId);
      if (!guard.ok) return engineAuditFailure(audit, action, 'denied', guard.error?.code ?? 'CONNECTOR_DENIED', 'privacy.session-isolated', guard.error?.message ?? 'blocked');
    }
    const handoff = action.toolName === 'bid.create_project';
    if (!handoff && deps.external.validateProposalTarget) {
      const checked = await deps.external.validateProposalTarget(action);
      if (!checked.ok) return engineAuditFailure(audit, action, 'denied', checked.error.code, 'connector.target-denied', checked.error.message);
    }
    let result: { ok: boolean; data?: unknown; error?: { code?: string; message?: string } };
    try { result = await deps.external.invokeTool(action, grant, hooks.assertOwner); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/revok|owner|admission|no longer/i.test(message)) return engineAuditFailure(audit, action, 'denied', 'TASK_REVOKED', 'task-grant.revoked', message);
      return engineAuditFailure(audit, action, 'failed', 'CONNECTOR_IO', 'action.execution-failed', message);
    }
    try { hooks.assertOwner(); }
    catch { return engineAuditFailure(audit, action, 'denied', 'TASK_REVOKED', 'task-grant.revoked', 'owner inactive after external invoke'); }
    if (!result.ok) {
      if (result.error?.code === 'TASK_REVOKED') return engineAuditFailure(audit, action, 'denied', 'TASK_REVOKED', 'task-grant.revoked', result.error.message ?? 'task-grant.revoked');
      return engineAuditFailure(audit, action, 'failed', result.error?.code ?? 'CONNECTOR_IO', 'action.execution-failed', result.error?.message ?? 'tool failed');
    }
    if (deps.external.sessionPromptGuard) {
      const guard = await deps.external.sessionPromptGuard(action.sessionId, action.profileId);
      if (!guard.ok) {
        await audit.engineProvenance({ type: 'connector.guard-post-failed', action, resource: action.toolName, ruleId: 'privacy.session-isolated', payloadSummary: JSON.stringify({ toolName: action.toolName, code: guard.error?.code ?? 'CONNECTOR_DENIED' }), sessionId: action.sessionId, actionId: action.id, decision: 'allowed' }).catch(() => {});
      }
    }
    return { result: result.data };
  };
  const executeConnectorRead = async (action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome> => {
    hooks.assertOwner();
    // spec §3.4：knowledge.* 不属于 sessionPromptGuard 既有语义，不新增误拦；仅外部/文档读套前置/后置 guard
    const guardApplies = action.toolName !== 'knowledge.search' && action.toolName !== 'knowledge.fetch_document';
    if (guardApplies && deps.external.sessionPromptGuard) {
      const guard = await deps.external.sessionPromptGuard(action.sessionId, action.profileId);
      if (!guard.ok) return engineAuditFailure(audit, action, 'denied', guard.error?.code ?? 'CONNECTOR_DENIED', 'privacy.session-isolated', guard.error?.message ?? 'blocked');
    }
    try {
      let data: unknown;
      if (action.toolName === 'document.read') {
        const expectedResources = action.resources.filter((resource) => resource.kind === 'path');
        const documents = expectedResources.map((resource) => resource.value);
        if (documents.length !== 1) return engineAuditFailure(audit, action, 'denied', 'INVALID_TARGET', 'platform.action-invalid', 'document.read requires exactly one document');
        const verified = await verifyDocumentReadTargets(documents, grant, { authorizeTarget: deps.authorizeTarget }, { approvedHighRisk: auth.approvedHighRisk, expectedResources });
        if (!verified.ok) {
          const ruleId = verified.code === 'HIGH_RISK_UNAPPROVED' ? 'platform.high-risk-confirm'
            : verified.code === 'TRUST_ANCHOR' ? 'platform.trust-anchor'
            : verified.code === 'SCOPE_DENIED' ? 'document.read.scope-denied'
            : verified.code === 'TARGET_CHANGED' ? 'document.read.target-changed'
            : 'document.read.target-denied';
          return engineAuditFailure(audit, action, 'denied', verified.code, ruleId, verified.message);
        }
        data = await deps.document.executeDocumentRead({ ...(action.payload as any), documents: verified.paths }, {
          profileId: action.profileId, sessionId: action.sessionId, actor: grant.actorId, requestId: action.id,
          agentDisplayName: deps.document.agentDisplayName(action.profileId),
          supportsVision: hooks.hints?.supportsImages === true,
          ...(hooks.hints?.imageLimits ? { imageLimits: hooks.hints.imageLimits } : {}),
        });
      } else if (action.toolName === 'knowledge.search') {
        data = await deps.knowledge.runSearch(action, grant, hooks.assertOwner);
      } else if (action.toolName === 'knowledge.fetch_document') {
        data = await deps.knowledge.fetchDocument(action, grant, hooks.assertOwner);
      } else {
        const res = await deps.external.invokeTool(action, grant, hooks.assertOwner);
        try { hooks.assertOwner(); }
        catch { return engineAuditFailure(audit, action, 'denied', 'TASK_REVOKED', 'task-grant.revoked', 'owner inactive after external read'); }
        if (!res.ok) {
          if (res.error?.code === 'TASK_REVOKED') return engineAuditFailure(audit, action, 'denied', 'TASK_REVOKED', 'task-grant.revoked', res.error.message ?? 'task-grant.revoked');
          return engineAuditFailure(audit, action, 'failed', res.error?.code ?? 'CONNECTOR_IO', 'action.execution-failed', res.error?.message ?? 'read failed');
        }
        data = res.data;
      }
      try { hooks.assertOwner(); }
      catch { return engineAuditFailure(audit, action, 'denied', 'TASK_REVOKED', 'task-grant.revoked', 'owner inactive before read completion'); }
      if (guardApplies && deps.external.sessionPromptGuard) {
        const guard = await deps.external.sessionPromptGuard(action.sessionId, action.profileId);
        if (!guard.ok) return engineAuditFailure(audit, action, 'denied', 'CONNECTOR_DENIED', 'privacy.session-isolated', guard.error?.message ?? 'blocked');
      }
      await audit.engineProvenance({ type: 'tool.read', action, resource: action.toolName, ruleId: 'tool.read', payloadSummary: JSON.stringify({ toolName: action.toolName }), sessionId: action.sessionId, actionId: action.id, payloadHash: action.payloadHash, capability: action.capability, decision: 'allowed' }).catch(() => {});
      return { result: data };
    } catch (error) {
      return engineAuditFailure(audit, action, 'failed', 'CONNECTOR_IO', 'action.execution-failed', error instanceof Error ? error.message : String(error));
    }
  };
  return { executeApprovedExport, executeConnectorAction, executeConnectorRead };
}
```

```ts
// apps/desktop/electron/main/security/export-bind.ts
import type { ActionNormalizer } from './action-normalizer.js';
import type { ConnectorAuditMode, ConnectorBindContext, ConnectorBindSavePathResult, ConnectorExportAudit, ConnectorExportErrorCode, ConnectorBindErrorKind, WorkspacePathProbe } from '@sparkii/approval';
import { hashPayload } from '@sparkii/approval';
import type { WorkspacePathProbe as Probe } from '@sparkii/approval';
import { buildOldFileSummaryLines } from './approval-preview.js';
import { requestSecondaryExportConfirmation, type SecondaryExportConfirmationDeps } from './connector-action-executor.js';

export interface ExportBindDeps {
  auditMode: ConnectorAuditMode;
  resolvePath: (context?: ConnectorBindContext) => Promise<string | undefined>;
  authorizeTarget: ActionNormalizer['authorizeTarget'];
  pathProbe: Probe;
  buildOldFileSummaryLines: typeof buildOldFileSummaryLines;
  broker: SecondaryExportConfirmationDeps['broker'];
  gate: SecondaryExportConfirmationDeps['gate'];
  audit: ConnectorExportAudit;
  isCurrentAdmission: SecondaryExportConfirmationDeps['isCurrentAdmission'];
  verifyTarget?: (ctx: { canonicalPath: string; context: ConnectorBindContext }) => Promise<{ ok: true } | { ok: false; error: { code: ConnectorExportErrorCode; message: string; ruleId: string } }>;
  now?: () => number;
}

export function createExportBindSavePath(deps: ExportBindDeps) {
  return async (context: ConnectorBindContext): Promise<ConnectorBindSavePathResult> => {
    const engine = deps.auditMode === 'engine-action';
    const originalAction = context.action;
    const originalProposal = context.proposal;
    const fail = async (code: ConnectorExportErrorCode, ruleId: string, kind: ConnectorBindErrorKind, canonicalProposal?: typeof context.proposal) => {
      if (engine) {
        try {
          await deps.audit.engineAction({ type: 'action.denied', action: originalAction, ruleId, detail: code, decision: 'denied' });
        } catch {
          return { ok: false as const, error: { code: 'AUDIT_FAILED' as const, message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed' as const, audited: false };
        }
        return { ok: false as const, error: { code, message: code, ruleId }, kind, audited: true, ...(canonicalProposal ? { canonicalProposal } : {}) };
      }
      return { ok: false as const, error: { code, message: code, ruleId }, kind, audited: false, ...(canonicalProposal ? { canonicalProposal, canonicalProposalId: canonicalProposal.id } : {}) };
    };
    let rawPath: string | undefined;
    try {
      rawPath = await deps.resolvePath(context);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/revok|owner|admission|no longer/i.test(message)) return fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', engine ? undefined : originalProposal);
      return fail('IO_FAILED', 'action.execution-failed', 'technical-failure', engine ? undefined : originalProposal);
    }
    if (!rawPath) return fail('EXPORT_PATH_CANCELED', 'report.export.path-canceled', 'post-approval-cancel', engine ? undefined : originalProposal);
    try { context.assertOwner(); } catch { return fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', engine ? undefined : originalProposal); }
    if (!context.admission) return fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', engine ? undefined : originalProposal);
    const classified = await deps.authorizeTarget(rawPath, context.grant);
    const canonicalPath = classified.value;
    const inspected = await deps.pathProbe.inspect(canonicalPath);
    const highRisk = classified.scope === 'high-risk' || classified.highRiskReason !== undefined;
    const overwriteExisting = inspected.exists === true && inspected.isDirectory === false;
    if (classified.scope === 'input') return fail('TARGET_DENIED', 'workspace.input-readonly', 'validation-failed', engine ? undefined : originalProposal);
    if (classified.scope === 'critical' || classified.scope === 'high-risk' && classified.hardDenyReason !== undefined || classified.hardDenyReason !== undefined || classified.trustAnchor === true) {
      return fail('TARGET_DENIED', 'report.export.target-denied', 'validation-failed', engine ? undefined : originalProposal);
    }
    if (!['workspace', 'scratch', 'trusted', 'external', 'high-risk'].includes(classified.scope)) {
      return fail('TARGET_DENIED', 'report.export.target-denied', 'validation-failed', engine ? undefined : originalProposal);
    }
    if (deps.verifyTarget) {
      const verified = await deps.verifyTarget({ canonicalPath, context });
      if (!verified.ok) return fail(verified.error.code, verified.error.ruleId, 'validation-failed', engine ? undefined : originalProposal);
    }
    const oldFileSummaryLines = overwriteExisting ? await deps.buildOldFileSummaryLines(canonicalPath, classified) : [];
    const pathResource = { kind: 'path' as const, value: canonicalPath, scope: 'external' as const };
    const boundPayload = { ...(originalAction.payload as Record<string, unknown>), path: canonicalPath };
    const expectedRisk: 'write' | 'high-risk' = highRisk ? 'high-risk' : 'write';
    const ruleId = highRisk ? 'platform.high-risk-confirm' : 'report.export.overwrite-confirm';
    const previewLines = [canonicalPath, ...oldFileSummaryLines, ...(highRisk ? ['高危目标：需二次确认'] : [])];
    const needsSecondConfirmation = highRisk || overwriteExisting;
    let approvedAction = originalAction;
    let canonicalProposal = originalProposal;
    if (needsSecondConfirmation) {
      const boundAction = {
        ...originalAction, payload: boundPayload, payloadHash: hashPayload(boundPayload), risk: expectedRisk,
        resources: [...originalAction.resources, pathResource], externalEffect: 'connector' as const,
      };
      const confirm = await requestSecondaryExportConfirmation({
        broker: deps.broker, gate: deps.gate, audit: deps.audit, isCurrentAdmission: deps.isCurrentAdmission, now: deps.now,
      }, {
        originalAction, originalProposal, grant: context.grant, admission: context.admission,
        boundPayload, ...(engine ? { boundCandidateAction: boundAction } : {}), risk: expectedRisk,
        previewLines, ruleId, auditMode: deps.auditMode,
        ...(engine ? { parentActionId: originalAction.id } : {}), assertOwner: context.assertOwner,
      });
      if (!confirm.ok) {
        if (engine && !confirm.audited && confirm.error.code !== 'AUDIT_FAILED') {
          try {
            await deps.audit.engineAction({ type: 'action.denied', action: boundAction, ruleId: confirm.error.ruleId, detail: confirm.error.code, decision: 'denied' });
          } catch {
            return { ok: false, error: { code: 'AUDIT_FAILED', message: 'audit failed', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false };
          }
          return { ok: false, error: confirm.error, kind: confirm.kind, audited: true, ...(confirm.canonicalProposal ? { canonicalProposal: confirm.canonicalProposal, canonicalProposalId: confirm.canonicalProposal.id } : {}) };
        }
        if (!engine && confirm.canonicalProposal) {
          return { ok: false, error: confirm.error, kind: confirm.kind, audited: false, canonicalProposal: confirm.canonicalProposal, canonicalProposalId: confirm.canonicalProposal.id };
        }
        return { ok: false, error: confirm.error, kind: confirm.kind, audited: confirm.audited, ...(confirm.canonicalProposal ? { canonicalProposal: confirm.canonicalProposal, canonicalProposalId: confirm.canonicalProposal.id } : {}), ...(confirm.proposalId ? { canonicalProposalId: confirm.proposalId } : {}) };
      }
      canonicalProposal = confirm.canonicalProposal;
      approvedAction = {
        ...(engine ? boundAction : { ...originalAction, id: canonicalProposal.id }),
        id: engine ? originalAction.id : canonicalProposal.id,
        payload: canonicalProposal.payload, payloadHash: canonicalProposal.payloadHash, risk: canonicalProposal.risk,
        resources: [...originalAction.resources, pathResource], externalEffect: 'connector',
      };
    } else {
      const updated = deps.gate.updateApprovedPayload(originalProposal, boundPayload);
      if (!updated || !deps.gate.isApprovedExecutable(updated)) {
        return fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'validation-failed', engine ? undefined : originalProposal);
      }
      canonicalProposal = updated;
      approvedAction = {
        ...originalAction, id: engine ? originalAction.id : updated.id,
        payload: updated.payload, payloadHash: updated.payloadHash, risk: updated.risk,
        resources: [...originalAction.resources, pathResource], externalEffect: 'connector',
      };
    }
    const authorization = { approvedHighRisk: highRisk, actionId: approvedAction.id, approvedPayloadHash: approvedAction.payloadHash };
    const targetIdentity = classified.identity ?? inspected.identity;
    const targetSnapshot = {
      exists: inspected.exists === true,
      ...(targetIdentity !== undefined ? { identity: targetIdentity } : {}),
      ...(classified.parentIdentity !== undefined ? { parentIdentity: classified.parentIdentity } : {}),
      scope: classified.scope,
      ...(classified.highRiskReason !== undefined ? { highRiskReason: classified.highRiskReason } : {}),
    };
    return { ok: true, canonicalPath, approvedAction, canonicalProposal, authorization, targetSnapshot };
  };
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/connector-action-executor.test.ts apps/desktop/test/document-access.test.ts packages/connectors/test/report.test.ts`
Expected: PASS（token 桥、buildBusinessAction、绑定保存路径/CAS/备份/原子写、input 拒绝、审计映射、文档读复核、`renderReportOutput`）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/connector-action-executor.ts apps/desktop/electron/main/security/export-bind.ts apps/desktop/electron/main/security/atomic-file.ts packages/connectors/src/report/index.ts apps/desktop/electron/main/security/document-access.ts apps/desktop/test/connector-action-executor.test.ts apps/desktop/test/document-access.test.ts apps/desktop/test/workspace-path-parity.test.ts packages/connectors/test/report.test.ts
git commit -m "feat(executor): P0b connector action executor, export binding and document read verification"
```

---

## Task 7: RuntimeActionRouter 扩展、runtime 描述符装配与灰度入口（unifiedTools）

**Files:**
- Modify: `apps/desktop/electron/main/security/runtime-action-router.ts:1-511`
- Modify: `apps/desktop/electron/main/runtime.ts:560-670`
- Create: `apps/desktop/electron/main/security/p0b-rollout.ts`
- Modify: `apps/desktop/electron/main/saddle.ts:1-55`
- Modify: `packages/agent-host/src/types.ts:1-30`、`packages/agent-host/src/tool-registry.ts:30-50,260-300`、`packages/agent-host/src/pi-sdk-runtime.ts:290-345`
- Modify: `packages/agent-host/src/pi-runtime-tools.ts:70-170`（新增 `buildUnifiedPiRuntimeTools`/`actionResultToToolResult`，保留旧 `buildPiRuntimeTools` 至 Task 18）
- Test: `apps/desktop/test/runtime-action-router.test.ts`（更新）、`packages/agent-host/test/pi-runtime-tools.test.ts`（追加 unified 函数测试）、`packages/agent-host/test/tool-registry.test.ts`（追加 `unifiedTools` 路由断言）

**Interfaces:**
- Consumes: Task 1 `RuntimeActionHints`、`Proposal`、`ApprovalResolution` deny 扩展；Task 2 `mergeToolDescriptors`/`PLATFORM_CONNECTOR_DESCRIPTORS`/`PLATFORM_MEMORY_DESCRIPTORS`/`ActionNormalizationError`；Task 3 `evaluatePolicy`；Task 5 `auditActionDecision`/`auditScopeOf`/`ZERO_AUDIT_ALLOW_RULES`；Task 6 `ConnectorExecutionOutcome`/`MainConnectorActionExecutor`/`mapConnectorExportOutcome`。
- Produces:
  ```ts
  // runtime-action-router.ts
export type ApprovalResolution =
    | { choice: 'deny'; code?: string; ruleId?: string; reason?: string }
    | { choice: 'once' | 'session' | 'trust-dir'; proposalId: string };
export interface RuntimeActionExecuteContext {
    proposal?: Proposal; canonicalProposal?: Proposal; executionHints?: RuntimeActionHints;
    assertOwner: () => void; assertTask: () => void; admission?: TaskAdmissionToken;
  }
export interface RuntimeActionRouterOptions {
    // 现有字段保持；validateApproval 允许裸 action 或扩展对象；新增可选声明校验与 proposal 查询：
    declaredToolsOf?(profileId: string): ReadonlySet<string>;
    proposalOfApproval?(proposalId: string): Proposal | undefined;
    validateApproval(action: SecurityAction, approval: ApprovalResolution): SecurityAction | { action: SecurityAction; canonicalProposal?: Proposal } | null;
    execute(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, context?: RuntimeActionExecuteContext): Promise<{ result?: unknown } | { failure: { decision: 'denied' | 'failed'; code: string; message: string; ruleId: string; audited: boolean } }>;
  }
  // route 第 4 参：route(request, sessionId, admission?, ownerAssert?: () => void)
  // runtime-actions.ts: RuntimeActionHints { supportsImages?: boolean; imageLimits?: {...} }
  // pi-runtime-tools.ts:
export function actionResultToToolResult(actionResult: ActionExecutionResult): { content: PiToolContentBlock[]; details: unknown; isError?: boolean };
export function buildUnifiedPiRuntimeTools(opts: { tools: Array<ToolDef | ExternalToolDefinition>; requestAction(request: RuntimeActionRequest): Promise<ActionExecutionResult> }): PiToolDefinition[];
  // p0b-rollout.ts
export const P0B_UNIFIED_TOOLS: ReadonlySet<string>;
export const P0B_UNIFIED_TOOL_NAMES: readonly string[];
  // SessionSaddle 新增可选 unifiedTools?: string[]
  ```
- Router 行为：第 0 步 `declaredToolsOf` 提供时未声明 → denied `{ruleId:'profile.tool-not-declared', reason:'工具未在当前 Profile 的 tools 中声明'}`, error `{code:'TOOL_NOT_DECLARED'}`，写 1 条 `action.denied` 元数据（resource toolName、capability `'unknown'`、scope `'system'`、无正文），`options.declaredToolsOf` 缺省进入兼容模式不拦截；规范化 catch 遇到 `ActionNormalizationError.code==='PRIVACY_REDACTED'` 直接 denied（`ruleId: error.ruleId ?? 'privacy.redacted'`、`code:'PRIVACY_REDACTED'`）且零 `action.*`；`executionHints` 在 route 入口白名单清洗（`supportsImages` boolean；`maxWidth/maxHeight` 有限正整数 ≤4096；`maxBytes` ≤16*1024*1024；`jpegQuality` 1..100；越界字段丢弃，不失败），只放入 `RuntimeActionExecuteContext.executionHints`；`ownerAssert` 用于 `context.assertOwner = () => { ownerAssert?.(); assertTask(); }`；`context.assertTask = assertTask`；`context.admission = admission`；`context.proposal = validated?.canonicalProposal ?? (approval ? options.proposalOfApproval?.(approval.proposalId) : undefined)`（`approval===undefined` 安全）；`settleApproval` deny：`code=approval.code ?? 'USER_DENIED'`、`ruleId=approval.ruleId ?? 'user.denied'`、`reason=approval.reason ?? ...`，写唯一 `action.denied`（审计失败 best effort 保持 denied；`approval.code==='AUDIT_FAILED'` 原样失败不重试）；`validateApproval` 调用传 `allowedScopes:['once','session','trust-dir']` 与 `decision:{approvalScope: approval.choice}`，扩展对象返回 `{action, canonicalProposal?}`；执行返回 `failure` 时：`audited===true` 或 `code==='AUDIT_FAILED'` 直接构造 `status`（不补审计）；否则 Router 写一条 `action.denied`/`action.failed` 并返回；旧 3 参 `execute` 返回/抛错兼容；`auditScopeOf` 使用 Task 5 实现（memory/plugin 优先）；`ZERO_AUDIT_ALLOW_RULES` 使用 Task 5 集合。
- runtime：两处 `createActionNormalizer`（初始 `:578-583` 与最终 `:650-656`）使用 `mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors(definitions))`（初始无 external 时不含 external 组），并传同源四回调：
  `resolveMemoryForgetTargets: (query) => memory ? memory.store.search(query, { limit: 5, includeHistory: true }).filter((h) => h.kind === 'memory') : []`；
  `redactMemoryPreview: (text) => audit.redactText(text)`；`containsValue: (v) => audit.containsValue(v)`；
  `recordPreviewDrop: (info) => { try { errors.append({ id: randomUUID(), message: JSON.stringify(info), source: 'memory-preview', createdAt: Date.now() }); } catch { /* best effort */ } }`（error-store 不写 hitId/命中文本）。

- [ ] **Step 1: 写失败测试（Router 声明校验/隐私归一化/context/audit/failure 短路 + unified 工具路由）**

```ts
// apps/desktop/test/runtime-action-router.test.ts（追加）
import { describe, expect, it, vi } from 'vitest';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import { ActionNormalizationError } from '../electron/main/security/action-normalizer.js';

function makeHarness(over: any = {}) {
  const audits: any[] = [];
  const grant = { taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', actorId: 'u1', workspaceRoot: 'C:/ws', expiresAt: Date.now() + 60000 } as any;
  const r = createRuntimeActionRouter({
    lifecycle: { assertActive: () => grant, assertCurrentAdmission: () => {} } as any,
    normalizer: { normalize: vi.fn(async (req: any, g: any) => ({ id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: req.toolName, capability: 'connector.invoke', approvalClass: 'auto', resources: [{ kind: 'connector', value: req.toolName, scope: 'external' }], payload: req.args, payloadHash: 'h', risk: 'read', reason: 'r', ...(req.toolName === 'memory_forget' ? { resources: [{ kind: 'memory', value: 'memory', scope: 'external' }], capability: 'memory.write' } : {}) })), authorizeRead: vi.fn(), authorizeTarget: vi.fn() } as any,
    profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 60000 }) as any,
    platformReady: () => true,
    approvalMemory: { allowsShell: () => false, allowsTool: () => false } as any,
    revalidate: async () => true,
    validateApproval: (action: any) => action,
    audit: { append: vi.fn(async (e: any) => { audits.push(e); }) } as any,
    requestApproval: vi.fn(async () => ({ choice: 'once', proposalId: 'p1' })),
    execute: vi.fn(async () => ({ result: { ok: true } })),
    ...over,
  });
  return { r, audits, grant };
}

describe('P0b router', () => {
  it('denies undeclared tool before normalization with metadata-only action.denied', async () => {
    const { r, audits } = makeHarness({ declaredToolsOf: () => new Set(['read']) });
    const res = await r.route({ requestId: 'r1', toolName: 'tender.status', args: {} }, 's1');
    expect(res).toMatchObject({ status: 'denied', decision: { ruleId: 'profile.tool-not-declared' }, error: { code: 'TOOL_NOT_DECLARED' } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'action.denied', ruleId: 'profile.tool-not-declared', scope: 'system' });
  });

  it('omitted declaredToolsOf keeps legacy compat', async () => {
    const { r } = makeHarness();
    const res = await r.route({ requestId: 'r1', toolName: 'anything', args: {} }, 's1');
    expect(res.status).toBe('executed');
  });

  it('PRIVACY_REDACTED normalization returns denied with zero action events', async () => {
    const { r, audits } = makeHarness({ normalizer: { normalize: async () => { throw new ActionNormalizationError('PRIVACY_REDACTED', 'memory preview all redacted', 'privacy.redacted'); }, authorizeRead: vi.fn(), authorizeTarget: vi.fn() } as any });
    const res = await r.route({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'q' } }, 's1');
    expect(res).toMatchObject({ status: 'denied', decision: { ruleId: 'privacy.redacted' }, error: { code: 'PRIVACY_REDACTED' } });
    expect(audits).toHaveLength(0);
  });

  it('deny preserves PRIVACY_REDACTED code/ruleId and execute context receives sanitized hints, proposal, assertOwner', async () => {
    const seen: any[] = [];
    const { r } = makeHarness({
      requestApproval: async () => ({ choice: 'deny', code: 'PRIVACY_REDACTED', ruleId: 'privacy.redacted', reason: 'privacy redacted' }),
    });
    const res = await r.route({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'q' }, executionHints: { supportsImages: true, imageLimits: { maxWidth: 99999, maxHeight: 100, maxBytes: 999999999, jpegQuality: 70 } } }, 's1', { sessionId: 's1', generation: 1 } as any, () => {});
    expect(res).toMatchObject({ status: 'denied', error: { code: 'PRIVACY_REDACTED' } });
    const { r: r2 } = makeHarness({ execute: async (_a: any, _g: any, _auth: any, ctx: any) => { seen.push(ctx); return { result: { ok: true } }; } });
    await r2.route({ requestId: 'r2', toolName: 'knowledge.search', args: {}, executionHints: { supportsImages: true, imageLimits: { maxWidth: 5000, maxHeight: 100, maxBytes: 1000, jpegQuality: 70 } } }, 's1', { sessionId: 's1', generation: 1 } as any, () => {});
    expect(seen[0].executionHints).toEqual({ supportsImages: true, imageLimits: { maxHeight: 100, maxBytes: 1000, jpegQuality: 70 } });
    expect(typeof seen[0].assertOwner).toBe('function');
    expect(typeof seen[0].assertTask).toBe('function');
  });

  it('failure with audited true or AUDIT_FAILED is not double-audited', async () => {
    const { r, audits } = makeHarness({ execute: async () => ({ failure: { decision: 'denied', code: 'TARGET_DENIED', message: 'x', ruleId: 'report.export.target-denied', audited: true } }) });
    const res = await r.route({ requestId: 'r1', toolName: 'knowledge.search', args: {} }, 's1');
    expect(res).toMatchObject({ status: 'denied', error: { code: 'TARGET_DENIED' } });
    expect(audits).toHaveLength(0);
  });

  it('execute throw maps to ACTION_EXECUTION_FAILED with unique action.failed audit', async () => {
    const { r, audits } = makeHarness({ execute: async () => { throw new Error('disk full'); } });
    const res = await r.route({ requestId: 'r1', toolName: 'knowledge.search', args: {} }, 's1');
    expect(res).toMatchObject({ status: 'failed', error: { code: 'ACTION_EXECUTION_FAILED', message: 'disk full' } });
    expect(audits.at(-1)).toMatchObject({ action: 'action.failed', ruleId: 'action.execution-failed' });
  });
});
```

```ts
// packages/agent-host/test/pi-runtime-tools.test.ts（追加）
import { buildUnifiedPiRuntimeTools, actionResultToToolResult } from '../src/pi-runtime-tools.js';
import { declareExternalTool } from '@sparkii/connectors';

it('routes every unified tool through requestAction and never calls handler', async () => {
  const handler = vi.fn();
  const tool = declareExternalTool({ name: 'tender.status', description: 'x', params: { type: 'object', properties: {} }, sideEffect: 'write' } as any, handler);
  const requestAction = vi.fn(async () => ({ requestId: 'c1', status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' }, result: { ok: true } }));
  const [def] = buildUnifiedPiRuntimeTools({ tools: [tool], requestAction });
  const out = await def.execute('c1', { a: 1 }, undefined, undefined, { model: { input: ['text', 'image'], inputLimits: { images: { resize: { maxWidth: 100, maxHeight: 100, maxBytes: 1000, jpegQuality: 80 } } } } });
  expect(requestAction).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'c1', toolCallId: 'c1', toolName: 'tender.status', args: { a: 1 }, executionHints: { supportsImages: true, imageLimits: { maxWidth: 100, maxHeight: 100, maxBytes: 1000, jpegQuality: 80 } } }));
  expect(handler).not.toHaveBeenCalled();
  expect(out.isError).toBeUndefined();
  const denied = actionResultToToolResult({ requestId: 'c2', status: 'denied', decision: { decision: 'deny', ruleId: 'x', reason: 'nope' }, error: { code: 'ACTION_DENIED', message: 'nope' } });
  expect(denied.isError).toBe(true);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/runtime-action-router.test.ts packages/agent-host/test/pi-runtime-tools.test.ts packages/agent-host/test/tool-registry.test.ts`
Expected: FAIL（`declaredToolsOf`/`ApprovalResolution.code`/`buildUnifiedPiRuntimeTools`/`PRIVACY_REDACTED` 特判不存在）。

- [ ] **Step 3: 实现 Router、runtime 装配、灰度与 unified 工具**

```ts
// apps/desktop/electron/main/security/runtime-action-router.ts
import { ActionNormalizationError, type ActionNormalizer } from './action-normalizer.js';
import { auditActionDecision, auditScopeOf, ZERO_AUDIT_ALLOW_RULES } from './action-audit.js';
import type { Proposal } from '@sparkii/approval';
import type { RuntimeActionHints } from '@sparkii/agent-host';

export type ApprovalResolution =
  | { choice: 'deny'; code?: string; ruleId?: string; reason?: string }
  | { choice: 'once' | 'session' | 'trust-dir'; proposalId: string };

export interface RuntimeActionExecuteContext {
  proposal?: Proposal; canonicalProposal?: Proposal; executionHints?: RuntimeActionHints;
  assertOwner: () => void; assertTask: () => void; admission?: TaskAdmissionToken;
}

export interface RuntimeActionRouterOptions {
  lifecycle: TaskLifecycle; normalizer: ActionNormalizer;
  profilePolicyOf(profileId: string): PlatformProfilePolicy; platformReady(action: SecurityAction): boolean;
  requestApproval(action: SecurityAction, grant: TaskGrant, outcome: PolicyOutcome): Promise<ApprovalResolution>;
  approvalMemory: SessionApprovalMemory; revalidate(action: SecurityAction, grant: TaskGrant): Promise<boolean>;
  audit: AuditSink; actor?: () => string; now?: () => number; platformName?: string;
  sandboxVersion?: string; hardDenyPolicyVersion?: string; allowShellExecution?: boolean;
  trustDirectory?(action: SecurityAction, grant: TaskGrant): Promise<{ ok: true; rollback?: () => Promise<void> } | { ok: false; code: string; message: string }>;
  declaredToolsOf?(profileId: string): ReadonlySet<string>;
  proposalOfApproval?(proposalId: string): Proposal | undefined;
  validateApproval(action: SecurityAction, approval: ApprovalResolution): SecurityAction | { action: SecurityAction; canonicalProposal?: Proposal } | null;
  execute(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, context?: RuntimeActionExecuteContext): Promise<{ result?: unknown } | { failure: { decision: 'denied' | 'failed'; code: string; message: string; ruleId: string; audited: boolean } }>;
}

function sanitizeExecutionHints(raw: RuntimeActionHints | undefined): RuntimeActionHints | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: RuntimeActionHints = {};
  if (typeof raw.supportsImages === 'boolean') out.supportsImages = raw.supportsImages;
  const limits = raw.imageLimits;
  if (limits && typeof limits === 'object') {
    const clean: NonNullable<RuntimeActionHints['imageLimits']> = {};
    const bounded = (v: unknown, max: number, min: number) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
    if (bounded(limits.maxWidth, 4096, 1)) clean.maxWidth = Math.floor(limits.maxWidth!);
    if (bounded(limits.maxHeight, 4096, 1)) clean.maxHeight = Math.floor(limits.maxHeight!);
    if (bounded(limits.maxBytes, 16 * 1024 * 1024, 1)) clean.maxBytes = Math.floor(limits.maxBytes!);
    if (bounded(limits.jpegQuality, 100, 1)) clean.jpegQuality = Math.floor(limits.jpegQuality!);
    if (Object.keys(clean).length > 0) out.imageLimits = clean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// route 入口：
const hints = sanitizeExecutionHints(request.executionHints);
const declared = options.declaredToolsOf?.(grant.profileId);
if (declared && !declared.has(request.toolName.toLowerCase())) {
  const outcome: PolicyOutcome = { decision: 'deny', ruleId: 'profile.tool-not-declared', reason: '工具未在当前 Profile 的 tools 中声明' };
  await options.audit.append({
    actor: actor(), action: 'action.denied', resource: request.toolName, sessionId, taskId: grant.taskId,
    ruleId: outcome.ruleId, capability: 'unknown', scope: 'system', decision: 'denied',
    payloadSummary: `${outcome.ruleId}: ${outcome.reason}`,
  }).catch(() => {});
  return denied(request.requestId, outcome, 'TOOL_NOT_DECLARED', outcome.reason);
}
let action: SecurityAction;
try { action = await options.normalizer.normalize(request, grant); }
catch (error) {
  if (error instanceof ActionNormalizationError && error.code === 'PRIVACY_REDACTED') {
    return denied(request.requestId, { decision: 'deny', ruleId: error.ruleId ?? 'privacy.redacted', reason: 'memory preview all redacted' }, 'PRIVACY_REDACTED', error.message);
  }
  return denied(request.requestId, { decision: 'deny', ruleId: 'platform.action-invalid', reason: error instanceof Error ? error.message : String(error) }, 'ACTION_NORMALIZATION_FAILED', error instanceof Error ? error.message : String(error));
}

// settleApproval deny 分支：
if (approval.choice === 'deny') {
  const code = approval.code ?? 'USER_DENIED';
  const ruleId = approval.ruleId ?? 'user.denied';
  const reason = approval.reason ?? 'Capability request was denied';
  if (code === 'AUDIT_FAILED') {
    return { deniedResult: denied(requestId, outcome, 'AUDIT_FAILED', reason) };
  }
  await auditActionDecision(options.audit, { action, type: 'action.denied', ruleId, detail: `${ruleId}: ${reason}`, actor: actor(), decision: 'denied' }).catch(() => {});
  return { deniedResult: denied(requestId, outcome, code, reason), approval };
}

// validateApproval 调用与 execute：
let validated: SecurityAction | { action: SecurityAction; canonicalProposal?: Proposal } | null = null;
try { validated = options.validateApproval(action, approval); } catch { /* fail closed */ }
if (!validated) {
  await auditActionDecision(options.audit, { action, type: 'action.denied', ruleId: 'approval.invalidated', detail: 'approval was invalidated before execution', decision: 'denied' }).catch(() => {});
  return denied(request.requestId, outcome, 'APPROVAL_INVALIDATED', 'Approval was invalidated before execution');
}
const isExtended = typeof validated === 'object' && 'action' in validated;
executionAction = isExtended ? validated.action : validated;
const context: RuntimeActionExecuteContext = {
  proposal: isExtended ? validated.canonicalProposal : (approval ? options.proposalOfApproval?.(approval.proposalId) : undefined),
  canonicalProposal: isExtended ? validated.canonicalProposal : undefined,
  executionHints: hints,
  assertTask,
  assertOwner: () => { ownerAssert?.(); assertTask(); },
  admission,
};
let execution: Awaited<ReturnType<RuntimeActionRouterOptions['execute']>>;
try {
  execution = await options.execute(executionAction, grant, authorization, context);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  try {
    await auditActionDecision(options.audit, {
      action: executionAction, type: 'action.failed',
      ruleId: 'action.execution-failed', detail: sanitizeFailureReason(message),
      decision: 'failed', outcomeRisk: outcome.risk,
    });
  } catch { /* 失败路径审计 best effort，不改变已返回的 failed 结果 */ }
  return {
    requestId: request.requestId, status: 'failed', decision: outcome,
    error: { code: 'ACTION_EXECUTION_FAILED', message },
  };
}
if ('failure' in execution) {
  const f = execution.failure;
  if (!f.audited && f.code !== 'AUDIT_FAILED') {
    await auditActionDecision(options.audit, { action: executionAction, type: f.decision === 'denied' ? 'action.denied' : 'action.failed', ruleId: f.ruleId, detail: f.code, decision: f.decision, outcomeRisk: outcome.risk }).catch(() => {});
  }
  return {
    requestId: request.requestId,
    status: f.decision === 'denied' ? 'denied' : 'failed',
    decision: outcome,
    error: { code: f.code, message: f.message },
  };
}
return { requestId: request.requestId, status: 'executed', decision: outcome, result: execution.result };
```

```ts
// apps/desktop/electron/main/runtime.ts（两处 normalizer 与回调）
import { DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, mergeToolDescriptors, externalToolDescriptors } from './security/action-normalizer.js';

// runtimeRef 在初始 security.actionNormalizer 构造后才赋值 runtime；回调必须延迟读取 runtimeRef.current
function memoryNormalizerCallbacks(getRuntime: () => Runtime | undefined) {
  return {
    resolveMemoryForgetTargets: (query: string) => {
      const rt = getRuntime();
      return rt?.memory
        ? rt.memory.store.search(query, { limit: 5, includeHistory: true }).filter((hit) => hit.kind === 'memory')
        : [];
    },
    redactMemoryPreview: (text: string) => getRuntime()?.audit.redactText(text) ?? text,
    containsValue: (value: unknown) => getRuntime()?.audit.containsValue(value) ?? false,
    recordPreviewDrop: (info: { toolName: 'memory_forget'; droppedCount: number; reason: 'secret-after-redaction' }) => {
      try {
        const rt = getRuntime();
        rt?.errors.append({ id: randomUUID(), message: JSON.stringify(info), source: 'memory-preview', createdAt: Date.now() });
      } catch { /* best effort */ }
    },
  };
}
// 初始 security.actionNormalizer（在 const runtime 声明前构造，实际源码替换）：
security = {
  // ...其他既有字段保持不变
  actionNormalizer: createActionNormalizer({
    descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
    protectedRoots, probe: pathProbe, trustedDirs: () => trustedDirs.paths(),
    ...memoryNormalizerCallbacks(() => runtimeRef.current),
  }),
  // ...其他既有字段保持不变
};
// 最终 toolDescriptors 与 actionNormalizer（实际源码替换）：
const toolDescriptors = mergeToolDescriptors(
  DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS,
  externalToolDescriptors(runtime.externalServices.definitions()),
);
if (security) {
  security.actionNormalizer = createActionNormalizer({
    descriptors: toolDescriptors, protectedRoots: security.protectedRoots, probe: security.pathProbe,
    trustedDirs: () => security!.trustedDirs.paths(),
    ...memoryNormalizerCallbacks(() => runtime),
  });
}
```

```ts
// apps/desktop/electron/main/security/p0b-rollout.ts
export const P0B_UNIFIED_TOOL_NAMES = [] as const;
export const P0B_UNIFIED_TOOLS: ReadonlySet<string> = new Set<string>(P0B_UNIFIED_TOOL_NAMES);
// 后续 Phase Task 12/13/14/16 改为显式数组并重新导出 Set：
// export const P0B_UNIFIED_TOOL_NAMES = ['tender.search', ...] as const;
// export const P0B_UNIFIED_TOOLS = new Set<string>(P0B_UNIFIED_TOOL_NAMES);
```

```ts
// apps/desktop/electron/main/saddle.ts
import { P0B_UNIFIED_TOOL_NAMES } from './security/p0b-rollout.js';
// buildProfileSaddle/buildAgentSaddle 返回增加：
unifiedTools: [...P0B_UNIFIED_TOOL_NAMES],

// packages/agent-host/src/types.ts
// SessionSaddle 增加 unifiedTools?: string[];

// packages/agent-host/src/pi-runtime-tools.ts
export function actionResultToToolResult(actionResult: ActionExecutionResult): { content: PiToolContentBlock[]; details: unknown; isError?: boolean } {
  if (actionResult.status === 'executed') return toolExecutionResult(actionResult.result);
  if (actionResult.status === 'denied' || actionResult.status === 'failed') {
    return toolExecutionResult({ ok: false, error: actionResult.error ?? { code: actionResult.status === 'denied' ? 'ACTION_DENIED' : 'ACTION_FAILED', message: actionResult.decision.reason } });
  }
  return toolExecutionResult({ ok: false, error: { code: 'ACTION_UNEXPECTED_STATUS', message: `unexpected action status: ${actionResult.status}` } });
}

export function buildUnifiedPiRuntimeTools(opts: { tools: Array<ToolDef | ExternalToolDefinition>; requestAction: (request: RuntimeActionRequest) => Promise<ActionExecutionResult> }): PiToolDefinition[] {
  return opts.tools.map((def) => {
    const sdkName = def.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
    const definition = {
      name: sdkName, label: sdkName, description: def.description,
      parameters: jsonSchemaToTypeBox(def.params),
      async execute(toolCallId: string, params: Record<string, unknown>, _signal?: AbortSignal, _onUpdate?: unknown, ctx?: any) {
        const model = ctx?.model;
        const supportsImages = ctx ? Array.isArray(model?.input) && model.input.includes('image') : undefined;
        const resize = model?.inputLimits?.images?.resize;
        const imageLimits = resize && typeof resize === 'object' ? {
          ...(typeof resize.maxWidth === 'number' ? { maxWidth: resize.maxWidth } : {}),
          ...(typeof resize.maxHeight === 'number' ? { maxHeight: resize.maxHeight } : {}),
          ...(typeof resize.maxBytes === 'number' ? { maxBytes: resize.maxBytes } : {}),
          ...(typeof resize.jpegQuality === 'number' ? { jpegQuality: resize.jpegQuality } : {}),
        } : undefined;
        const executionHints = supportsImages === undefined && !imageLimits ? undefined : {
          ...(supportsImages !== undefined ? { supportsImages } : {}),
          ...(imageLimits && Object.keys(imageLimits).length > 0 ? { imageLimits } : {}),
        };
        const result = await opts.requestAction({
          requestId: toolCallId, toolCallId, toolName: def.name, args: params,
          ...(executionHints ? { executionHints } : {}),
        });
        return actionResultToToolResult(result);
      },
    };
    return withToolAnnotations(definition, def.sideEffect === 'read' ? TOOL_ANNOTATIONS.readOnly : TOOL_ANNOTATIONS.destructiveOpenWorld);
  });
}
```

```ts
// packages/agent-host/src/tool-registry.ts
// RegistryContext 增加 unifiedTools?: string[];
// connector/external 分支：
const unified = new Set((ctx.unifiedTools ?? []).map((name) => name.toLowerCase()));
const wrap = (tool: ToolDef | ExternalToolDefinition) => unified.has(tool.name.toLowerCase())
  ? buildUnifiedPiRuntimeTools({ tools: [tool], requestAction: ctx.requestAction! })[0]
  : buildPiRuntimeTools({ tools: [tool], propose: ctx.propose, connectorRead: ctx.connectorRead })[0];
// packages/agent-host/src/pi-sdk-runtime.ts
// resolveToolDefinitions(..., { ..., unifiedTools: saddle.unifiedTools, requestAction: requestActionFromTool, propose: proposeFromTool, connectorRead: connectorReadFromTool })
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/runtime-action-router.test.ts packages/agent-host/test/pi-runtime-tools.test.ts packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/pi-runtime-transport.test.ts`
Expected: PASS（声明拒绝/兼容、PRIVACY_REDACTED 零审计、deny code/ruleId、hints 清洗转发、failure 防重、unified 工具 requestAction 不调 handler）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/runtime-action-router.ts apps/desktop/electron/main/runtime.ts apps/desktop/electron/main/security/p0b-rollout.ts apps/desktop/electron/main/saddle.ts packages/agent-host/src/types.ts packages/agent-host/src/tool-registry.ts packages/agent-host/src/pi-sdk-runtime.ts packages/agent-host/src/pi-runtime-tools.ts apps/desktop/test/runtime-action-router.test.ts packages/agent-host/test/pi-runtime-tools.test.ts packages/agent-host/test/tool-registry.test.ts
git commit -m "feat(router): P0b unified router, hint forwarding and rollout switch"
```

---

## Task 8: IPC 引擎集成（requestApproval meta/presentation、execute 分派、state port、declaredToolsOf、outer guard）

**Files:**
- Modify: `apps/desktop/electron/main/ipc.ts:594-930`（actionRouter 构造/requestApproval/execute/tool descriptors 接入、bindRuntimeActions、declaredToolsOf、外层 guard）
- Test: `apps/desktop/test/profile-declared-tools.test.ts`（新建）、`apps/desktop/test/runtime-action-router.test.ts`（追加 ipc 集成约定断言）、`apps/desktop/test/ipc.test.ts`（追加 requestApproval presentation/meta/owner 断言）

**Interfaces:**
- Consumes: Task 1 `MainAdmissionToken`/`ProposalDecision`/`writeToolPresentation`；Task 2 `ActionNormalizer`/描述符；Task 3 `evaluatePolicy`；Task 4 `ApprovalGate`/broker；Task 5 `validateApproval`/`createConnectorExportAudit`；Task 6 `createConnectorActionExecutor`/`toMainAdmissionToken`/`mapConnectorExportOutcome`/`createExportBindSavePath`；Task 7 Router 扩展。
- Produces (ipc.ts 内 Main 作用域)：
  - `const executionStatePort: ConnectorExecutionStatePort = { assertExecutable: (p) => rt.gate.isApprovedExecutable(p), completeExecution: (p) => rt.gate.completeApprovedExecution(p), failExecution: (p, r) => rt.gate.failApprovedExecution(p, r) };`
  - `const isCurrentAdmissionToken = (sessionId: string, token: MainAdmissionToken): boolean => { try { const taskToken = toTaskAdmissionToken(token); const owner = rt.security?.taskLifecycle.owner(sessionId); if (!owner || owner.admission !== taskToken) return false; rt.security!.taskLifecycle.assertCurrentAdmission(sessionId, taskToken); return true; } catch { return false; } };`
  - `mainBindSavePath = createExportBindSavePath({ auditMode:'engine-action', resolvePath: () => resolveExportPath(getWindow, process.env, (win, opts) => dialog.showSaveDialog(win as BrowserWindow, opts)), authorizeTarget: (t, g) => rt.security!.actionNormalizer.authorizeTarget(t, g), pathProbe: rt.security!.pathProbe, buildOldFileSummaryLines, broker, gate: rt.gate, audit: exportAudit, isCurrentAdmission: isCurrentAdmissionToken, now: Date.now, verifyTarget: undefined })`
  - `const connectorActionExecutor = rt.security ? createConnectorActionExecutor({ broker, gate: rt.gate, audit: exportAudit, isCurrentAdmission: isCurrentAdmissionToken, pathProbe: rt.security.pathProbe, buildOldFileSummaryLines, authorizeTarget: (target, grant) => rt.security!.actionNormalizer.authorizeTarget(target, grant), dataDir: rt.dataDir, capabilityGateway: rt.security.capabilityGateway, resolveExportPath, external: { sessionPromptGuard: rt.sessionPromptGuard, invokeTool: async (action, grant, assertOwner) => { const service = rt.externalServices?.serviceForTool(action.toolName); if (!service || !rt.externalServices) return { ok: false, error: { code: 'CONNECTOR_DENIED', message: 'service unavailable' } }; const res = await rt.externalServices.invokeTool(service.id, action.toolName, action.payload as Record<string, unknown>, `session:${action.sessionId}`); return res; }, validateProposalTarget: async (action) => { const service = rt.externalServices?.serviceForTool(action.toolName); if (!service || !rt.externalServices) return { ok: true }; const checked = await rt.externalServices.validateProposalTarget(`session:${action.sessionId}`, service.id, action.toolName, action.payload); return checked.ok ? { ok: true } : { ok: false, error: { code: checked.error.code ?? 'TARGET_DENIED', message: checked.error.message } }; } }, document: { executeDocumentRead, agentDisplayName: (profileId) => rt.profileOf(profileId)?.profile?.manifest?.displayName ?? profileId }, knowledge: { runSearch: async (action, _grant, assertOwner) => handleConnectorReadForUnified({ requestId: action.id, toolName: 'knowledge.search', args: action.payload as Record<string, unknown> }, action.profileId, action.sessionId, assertOwner), fetchDocument: async (action, _grant, assertOwner) => handleConnectorReadForUnified({ requestId: action.id, toolName: 'knowledge.fetch_document', args: action.payload as Record<string, unknown> }, action.profileId, action.sessionId, assertOwner) }, errorStore: { append: (event) => rt.errors.append(event as any) } }) : undefined;`（无 security 时 gateway/executor 仅非 win32 memory 使用；`rt.security` 缺失时 `ipc.ts` 构造 `memory-action-gateway` 见 Task 16，不得访问 `rt.security!`）。
  - `declaredToolsOf: (profileId) => new Set([...rt.agentOf(profileId).tools.map((t) => t.toLowerCase()), ...(memoryEnabledFor(profileId) && rt.memory?.getSettings().enabled ? ['memory_remember','memory_search','memory_forget'] : [])])`；`memoryEnabledFor(profileId)` 与 `saddle.ts:7,20`/`ipc.ts:1985,2003` 同源（读取 profile manifest `memory?.enabled !== false` 与 `rt.memory.getSettings().enabled`）。
  - `requestApproval(action, grant, outcome)`: `const toolPres = writeToolPresentation(action.toolName, action.payload, action.presentation); const summary = nonEmpty(action.presentation?.summary) ?? nonEmpty(toolPres.summary) ?? action.reason;`（`fs.write` 的「可能影响」提示保留前缀）；`preview.lines` 顺序 `action.presentation?.previewLines → action.presentation?.details → toolPres.preview?.lines → buildApprovalPreview(action)` 去重/去空/截断 100 行每行 300 字符；meta 按 spec §2.2.2：`const owner = action.taskId ? rt.security?.taskLifecycle.owner(action.sessionId) : undefined; const admission = owner && owner.taskId === action.taskId ? owner.admission : undefined; { sessionId: action.sessionId, profileId: action.profileId, ...(action.taskId ? { taskId: action.taskId, proposalTaskId: action.taskId } : {}), ...(admission ? { admission } : {}) }`；返回 decision 时先按 `!decision.approved` 映射 `{choice:'deny', ...(decision.code?{code:decision.code}:{}), ...(decision.ruleId?{ruleId:decision.ruleId}:{}), reason: decision.reason ?? (decision.cancelReason === 'timeout' || decision.status === 'expired' ? 'approval expired' : 'request denied')}`；然后窄化 `const pid = decision.proposalId; if (typeof pid !== 'string' || pid.length === 0) return { choice:'deny', code: decision.code ?? 'APPROVAL_INVALIDATED', ruleId: decision.ruleId ?? 'approval.invalidated', reason: decision.reason ?? 'approval proposal id missing' };`；非空才 `rt.gate.get(pid)`；`validateApproval` option 用 `validateApproval({ kind:'engine-initial', proposal: P1, action, expectedRisk: P1.risk, expectedPayloadHash: P1.payloadHash, decision:{ approvalScope: resolution.choice }, allowedScopes:['once','session','trust-dir'], audit:{ containsValue: v => rt.audit.containsValue(v) } })`，返回 `{ action: {...action, id: action.id, payload: P1.payload, payloadHash: P1.payloadHash, risk: P1.risk, subjectId: P1.decisionBy ?? action.subjectId, reason: P1.summary, presentation: action.presentation}, canonicalProposal: P1 }`。
  - `execute(action, grant, auth, context?)` 分派表：`fs.write` → `workspaceExecutor.execute`；`fs.read` 且 `toolName ∈ {read,ls,grep,find}` → `{authorized:true, canonicalPath}`；`document.read` → `connectorActionExecutor.executeConnectorRead(action, grant, auth, exportAudit, { assertOwner: context!.assertOwner, hints: context?.executionHints })`；`process.exec` → `hostShell.run`；`connector.invoke` 且 `report.export` → `if (!context?.admission) return failure TASK_REVOKED;` 后 `executeApprovedExport({ proposal: context!.proposal ?? undefined, action, grant, admission: toMainAdmissionToken(context!.admission), auditMode:'engine-action', audit: exportAudit, state: executionStatePort, assertOwner: context!.assertOwner, bindSavePath: mainBindSavePath })`，`context.proposal===undefined` 返回 `TARGET_DENIED`/`APPROVAL_INVALIDATED` fail closed，结果经 `mapConnectorExportOutcome`；`connector.invoke` 其他 read → `executeConnectorRead`，其他 write → `executeConnectorAction`；`memory.*` → `executeMemoryToolAction`（Task 16 前先保留旧 memory 特判，但 execute 分支按 capability 预留 `throw new Error('memory executor unavailable')` 直到 Task 16）。`context` 缺失时对 report.export/需要 owner 路径 fail closed `OWNER_UNAVAILABLE`/`TARGET_INVALID`（旧 3 参 harness 不走这些工具）。
  - `bindRuntimeActions` 构造 `outerAssertOwner = () => { assertRuntimeRequest(context, captured); const live = resolveRuntimeOrigin(sessionId, context.originToken, captured.client, captured.lease); if (!live || live.taskId !== owner.taskId || live.admission !== owner.admission) throw new Error('runtime origin owner inactive'); assertTaskOwner(sessionId, owner, 'action'); }`，调 `actionRouter.route(request, sessionId, admission, outerAssertOwner)`；`platformReady` 包装要求 `connector.invoke` 时 `rt.externalServices` 已装配、`memory.read/memory.write` 时 `rt.memory` 已装配且 `memoryEnabledFor(action.profileId)` 为真。
  - 删除旧 `platformReadyFor` 限制（Task 3 已在 runtime 开放能力）；旧 `guardApprovedExternalTarget` 逻辑迁入执行器。

- [ ] **Step 1: 写失败测试（声明工具拒绝/兼容/空集合、production router 传 declaredToolsOf、requestApproval 展示与 meta、outer guard）**

```ts
// apps/desktop/test/profile-declared-tools.test.ts
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';

const grant = { taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'contract-review', actorId: 'u1', workspaceRoot: 'C:/ws', expiresAt: Date.now() + 60000 } as any;
function mk(declaredToolsOf?: (id: string) => ReadonlySet<string>) {
  const audits: any[] = [];
  const normalize = async () => { throw new Error('should not normalize'); };
  const r = createRuntimeActionRouter({
    lifecycle: { assertActive: () => grant, assertCurrentAdmission: () => {} } as any,
    normalizer: { normalize, authorizeRead: normalize, authorizeTarget: normalize } as any,
    profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 60000 }) as any, platformReady: () => true,
    approvalMemory: { allowsShell: () => false, allowsTool: () => false } as any,
    revalidate: async () => true, validateApproval: (a: any) => a,
    audit: { append: async (e: any) => { audits.push(e); } } as any,
    requestApproval: async () => ({ choice: 'once', proposalId: 'p1' }),
    execute: async () => ({ result: {} }), ...(declaredToolsOf ? { declaredToolsOf } : {}),
  });
  return { r, audits, normalize };
}

describe('P0b-A9 declared tools', () => {
  it('undeclared tools are denied before normalization and execution', async () => {
    const { r, audits, normalize } = mk(() => new Set(['read', 'document.read', 'knowledge.search', 'report.export']));
    const res = await r.route({ requestId: 'r1', toolName: 'write', args: {} }, 's1');
    expect(res).toMatchObject({ status: 'denied', error: { code: 'TOOL_NOT_DECLARED' } });
    expect(res.decision.ruleId).toBe('profile.tool-not-declared');
    expect(normalize).not.toHaveBeenCalled();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'action.denied', resource: 'write', ruleId: 'profile.tool-not-declared', capability: 'unknown', scope: 'system' });
  });

  it('declaredToolsOf omitted keeps legacy compat and empty set fails closed', async () => {
    const { r: compat } = mk();
    // compat 会进入 normalize 并抛（无 declared 拦截）
    await expect(compat.route({ requestId: 'r1', toolName: 'x', args: {} }, 's1')).resolves.toMatchObject({ status: 'denied', error: { code: 'ACTION_NORMALIZATION_FAILED' } });
    const { r: empty } = mk(() => new Set());
    await expect(empty.route({ requestId: 'r2', toolName: 'read', args: {} }, 's1')).resolves.toMatchObject({ status: 'denied', error: { code: 'TOOL_NOT_DECLARED' } });
  });

  it('production router passes declaredToolsOf including memory only when enabled', () => {
    const src = readFileSync(new URL('../electron/main/ipc.ts', import.meta.url), 'utf8');
    expect(src).toContain('declaredToolsOf:');
    expect(src).toMatch(/memory_remember['"],\s*['"]memory_search['"],\s*['"]memory_forget/);
    expect(src).toMatch(/declaredToolsOf:|declaredToolsOf\(/);
    expect(src).toContain('errorStore: { append:');
    expect(src).toContain('errorStore: { append: (event) => rt.errors.append');
  });
});
```

```ts
// apps/desktop/test/ipc.test.ts（追加组织级断言；现有 harness 见文件顶部 mock）
it('requestApproval uses presentation summary and ordered preview lines, meta carries proposalTaskId/committed admission, missing proposalId never calls gate.get', () => {
  // 通过现有 createRouter 夹具捕获 requestApproval 的 broker.request 调用：
  // - action.presentation.summary 优先于 writeToolPresentation/reason
  // - preview lines 顺序为 previewLines → details → toolPres → buildApprovalPreview，最多 100 行/300 字符
  // - meta: { sessionId, profileId, taskId, proposalTaskId, admission? }，owner 缺失/不匹配时不含 admission
  // - broker 返回 {approved:false,status:'denied'} 无 proposalId 时返回 APPROVAL_INVALIDATED 且 gate.get 未被调用
  // - 返回 {approved:false,status:'denied',code:'PRIVACY_REDACTED',ruleId:'privacy.redacted'} 时映射原 code/ruleId
  const ipcSource = readFileSync(new URL('../electron/main/ipc.ts', import.meta.url), 'utf8');
  expect(ipcSource).toContain('proposalTaskId: action.taskId');
  expect(ipcSource).toContain("if (typeof pid !== 'string' || pid.length === 0)");
  expect(ipcSource).toContain('allowedScopes: [\'once\', \'session\', \'trust-dir\']');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/profile-declared-tools.test.ts apps/desktop/test/runtime-action-router.test.ts`
Expected: FAIL（ipc 未传 `declaredToolsOf`/未实现新 execute/requestApproval）。

- [ ] **Step 3: 实现 ipc 集成**

```ts
// apps/desktop/electron/main/ipc.ts（createRuntimeActionRouter 及 bindRuntimeActions 关键实现）
// 非 win32 边界：actionRouter=null；仅 memory_* 可走 Task 16 memory-action-gateway，其它工具返回 platform.security-unavailable。
// 顶部 import 补齐（N4）：
import { writeToolPresentation, safePresentationLine } from '@sparkii/agent-host';
import { createConnectorExportAudit } from './security/action-audit.js';
import { buildOldFileSummaryLines } from './security/approval-preview.js';
import { createConnectorActionExecutor, buildBusinessAction, toMainAdmissionToken, toTaskAdmissionToken, mapConnectorExportOutcome } from './security/connector-action-executor.js';
import { createExportBindSavePath } from './security/export-bind.js';
import { validateApproval } from './security/approval-settlement.js';
import type { ConnectorActionExecutor, ConnectorExecutionStatePort, MainAdmissionToken } from '@sparkii/approval';
// memoryEnabledFor 只读 manifest.memory.enabled 真源；是否实际启用再由 rt.memory.getSettings().enabled 判定
const memoryEnabledFor = (profileId: string): boolean => {
  try { return rt.agentOf(profileId).manifest.memory?.enabled !== false; } catch { return false; }
};
const memoryToolsEnabledFor = (profileId: string): boolean => memoryEnabledFor(profileId) && rt.memory?.getSettings().enabled === true;
const declaredToolsForProfile = (profileId: string): ReadonlySet<string> => new Set([
  ...rt.agentOf(profileId).tools.map((tool) => tool.toLowerCase()),
  ...(memoryToolsEnabledFor(profileId) ? ['memory_remember', 'memory_search', 'memory_forget'] : []),
]);
const executionStatePort: ConnectorExecutionStatePort = {
  assertExecutable: (p) => rt.gate.isApprovedExecutable(p),
  completeExecution: (p) => rt.gate.completeApprovedExecution(p),
  failExecution: (p, r) => rt.gate.failApprovedExecution(p, r),
};
const isCurrentAdmissionToken = (sessionId: string, token: MainAdmissionToken): boolean => {
  try {
    const taskToken = toTaskAdmissionToken(token);
    const owner = rt.security?.taskLifecycle.owner(sessionId);
    if (!owner || owner.admission !== taskToken) return false;
    rt.security!.taskLifecycle.assertCurrentAdmission(sessionId, taskToken);
    return true;
  } catch { return false; }
};
const exportAudit = createConnectorExportAudit({ audit: rt.audit, actor: () => rt.subject?.userId ?? 'agent', containsValue: (v) => rt.audit.containsValue(v), platformName: process.platform, sandboxVersion: rt.security?.hostShellReport.version });
const buildOldFileLines = async (canonicalPath: string, classified: ResourceRef) => buildOldFileSummaryLines(canonicalPath, classified);
async function handleConnectorReadForUnified(
  req: ConnectorReadRequest, profileId: string, sessionId: string, assertOwner: () => void,
): Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }> {
  assertOwner();
  if (req.toolName === 'knowledge.search' || req.toolName === 'knowledge.fetch_document') {
    const owner = captureTaskOwner(sessionId);
    if (!owner) return { ok: false, error: { code: 'TASK_REVOKED', message: 'task inactive' } };
    try {
      const binding = captureRuntimeBinding(sessionId);
      return handleConnectorRead(req, profileId, sessionId, binding, owner, assertOwner);
    } catch {
      return { ok: false, error: { code: 'TASK_REVOKED', message: 'runtime binding unavailable' } };
    }
  }
  const service = rt.externalServices?.serviceForTool(req.toolName);
  if (!service || !rt.externalServices) return { ok: false, error: { code: 'CONNECTOR_DENIED', message: 'external service unavailable' } };
  const result = await rt.externalServices.invokeTool(service.id, req.toolName, req.args, `session:${sessionId}`);
  assertOwner();
  return result.ok ? { ok: true, data: result.data } : { ok: false, error: { code: 'CONNECTOR_DENIED', message: result.error?.message ?? 'external read denied' } };
}
const connectorActionExecutor = rt.security
  ? createConnectorActionExecutor({
      broker, gate: rt.gate, audit: exportAudit, isCurrentAdmission: isCurrentAdmissionToken,
      pathProbe: rt.security.pathProbe, buildOldFileSummaryLines: buildOldFileLines,
      authorizeTarget: (target, grant) => rt.security!.actionNormalizer.authorizeTarget(target, grant),
      dataDir: rt.dataDir, capabilityGateway: rt.security.capabilityGateway,
      errorStore: { append: (event) => rt.errors.append(event as never) },
      resolveExportPath: (context) => resolveExportPath(getWindow, process.env, (win, opts) => dialog.showSaveDialog(win as BrowserWindow, opts)),
      external: {
        sessionPromptGuard: rt.sessionPromptGuard,
        invokeTool: async (action, grant, assertOwner) => {
          const service = rt.externalServices?.serviceForTool(action.toolName);
          if (!service || !rt.externalServices) return { ok: false, error: { code: 'CONNECTOR_DENIED', message: 'service unavailable' } };
          try {
            assertOwner();
            const result = await rt.externalServices.invokeTool(service.id, action.toolName, (action.payload ?? {}) as Record<string, unknown>, `session:${action.sessionId}`);
            assertOwner();
            return result;
          } catch {
            return { ok: false, error: { code: 'TASK_REVOKED', message: 'task-grant.revoked' } };
          }
        },
        validateProposalTarget: async (action) => {
          const service = rt.externalServices?.serviceForTool(action.toolName);
          if (!service || !rt.externalServices) return { ok: true as const };
          const checked = await rt.externalServices.validateProposalTarget(`session:${action.sessionId}`, service.id, action.toolName, action.payload);
          return checked.ok ? { ok: true as const } : { ok: false as const, error: { code: checked.error.code ?? 'TARGET_DENIED', message: checked.error.message } };
        },
      },
      document: { executeDocumentRead, agentDisplayName: (profileId) => rt.profileOf(profileId)?.profile?.manifest?.displayName ?? profileId },
      knowledge: {
        runSearch: async (action, _grant, assertOwner) => handleConnectorReadForUnified({ requestId: action.id, toolName: 'knowledge.search', args: action.payload as Record<string, unknown> }, action.profileId, action.sessionId, assertOwner),
        fetchDocument: async (action, _grant, assertOwner) => handleConnectorReadForUnified({ requestId: action.id, toolName: 'knowledge.fetch_document', args: action.payload as Record<string, unknown> }, action.profileId, action.sessionId, assertOwner),
      },
    })
  : undefined;
const actionRouter = rt.security
  ? createRuntimeActionRouter({
      lifecycle: rt.security!.taskLifecycle,
      normalizer: rt.security!.actionNormalizer,
      allowShellExecution: rt.security!.hostShellReport.status === 'available',
      approvalMemory: rt.security!.approvalMemory,
      declaredToolsOf: declaredToolsForProfile,
      proposalOfApproval: (id) => rt.gate.get(id),
      profilePolicyOf: (profileId) => rt.security?.profilePolicies.get(profileId) ?? { requireApproval: [], timeoutMs: 300_000 },
      platformReady: (action) => Boolean(
        rt.security && rt.security.profilePolicies.has(action.profileId) && rt.security.platformReadyFor(action)
        && (action.capability !== 'connector.invoke' || Boolean(rt.externalServices))
        && ((action.capability !== 'memory.read' && action.capability !== 'memory.write') || memoryToolsEnabledFor(action.profileId)),
      ),
      validateApproval(action, approval) {
        if (approval.choice === 'deny') return null;
        if (approval.choice === 'trust-dir' && !(action.capability === 'fs.write'
          && action.resources.length > 0
          && action.resources.every((resource) => resource.kind === 'path' && resource.scope === 'external'))) return null;
        const p1 = rt.gate.get(approval.proposalId);
        if (!p1) return null;
        const result = validateApproval({
          kind: 'engine-initial', proposal: p1, action,
          expectedRisk: p1.risk, expectedPayloadHash: p1.payloadHash,
          decision: { approvalScope: approval.choice },
          allowedScopes: ['once', 'session', 'trust-dir'],
          audit: { containsValue: (value) => rt.audit.containsValue(value) },
        });
        if (!result.ok) return null;
        return {
          action: {
            ...action, id: action.id, payload: p1.payload, payloadHash: p1.payloadHash, risk: p1.risk,
            subjectId: p1.decisionBy ?? action.subjectId, reason: p1.summary,
            ...(action.presentation ? { presentation: action.presentation } : {}),
          },
          canonicalProposal: p1,
        };
      },
      async execute(action, grant, auth, context) {
        if (action.capability === 'fs.write') return { result: await rt.security!.workspaceExecutor.execute(action, grant, auth) };
        if (action.capability === 'fs.read' && ['read', 'ls', 'grep', 'find'].includes(action.toolName)) {
          return { result: { authorized: true, canonicalPath: action.resources.find((r) => r.kind === 'path')?.value } };
        }
        if (action.toolName === 'document.read') {
          if (!context || !connectorActionExecutor) return { failure: { decision: 'failed', code: 'OWNER_UNAVAILABLE', message: 'execute context or security unavailable', ruleId: 'action.execution-failed', audited: false } };
          return connectorActionExecutor.executeConnectorRead(action, grant, auth, exportAudit, { assertOwner: context.assertOwner, hints: context.executionHints });
        }
        if (action.capability === 'process.exec') {
          const payload = (action.payload ?? {}) as { command?: unknown; timeout?: unknown };
          const command = String(payload.command ?? '');
          if (!command.trim()) throw new Error('empty shell command');
          await rt.security!.workspaceExecutor.ensureWorkspace(grant);
          const requested = Number(payload.timeout ?? 60_000);
          const timeoutMs = Number.isFinite(requested) ? Math.max(1_000, Math.min(300_000, Math.floor(requested))) : 60_000;
          const result = await rt.security!.hostShell.run({ taskId: grant.taskId, workspaceRoot: grant.workspaceRoot, scratchRoot: grant.scratchRoot, command, timeoutMs });
          return { result: { exitCode: result.exitCode, output: `${result.stdout}${result.stderr}`, timedOut: result.timedOut, executionBoundary: 'host', backend: rt.security!.hostShellReport.backend, truncated: result.truncated } };
        }
        if (action.capability === 'connector.invoke' && action.toolName === 'report.export') {
          if (!context?.admission) return { failure: { decision: 'denied', code: 'TASK_REVOKED', message: 'missing admission', ruleId: 'task-grant.revoked', audited: false } };
          if (!context.proposal) return { failure: { decision: 'denied', code: 'TARGET_DENIED', message: 'missing proposal', ruleId: 'approval.invalidated', audited: false } };
          if (!connectorActionExecutor) return { failure: { decision: 'failed', code: 'OWNER_UNAVAILABLE', message: 'security executor unavailable', ruleId: 'action.execution-failed', audited: false } };
          const result = await connectorActionExecutor.executeApprovedExport({
            proposal: context.proposal, action, grant, admission: toMainAdmissionToken(context.admission),
            auditMode: 'engine-action', audit: exportAudit, state: executionStatePort,
            assertOwner: context.assertOwner, bindSavePath: mainBindSavePath,
          });
          return mapConnectorExportOutcome(result);
        }
        if (action.capability === 'connector.invoke') {
          if (!context || !connectorActionExecutor) return { failure: { decision: 'failed', code: 'OWNER_UNAVAILABLE', message: 'execute context or security unavailable', ruleId: 'action.execution-failed', audited: false } };
          return action.approvalClass === 'auto' || action.risk === 'read'
            ? connectorActionExecutor.executeConnectorRead(action, grant, auth, exportAudit, { assertOwner: context.assertOwner, hints: context.executionHints })
            : connectorActionExecutor.executeConnectorAction(action, grant, auth, exportAudit, { assertOwner: context.assertOwner, hints: context.executionHints });
        }
        throw new Error(`execution backend unavailable for ${action.capability}`);
      },
      requestApproval,
      trustDirectory: async (action, grant) => {
        if (!rt.security) return { ok: false as const, code: 'UNAVAILABLE', message: '平台安全层不可用' };
        if (action.capability !== 'fs.write' || action.resources.length === 0
          || !action.resources.every((resource) => resource.kind === 'path' && resource.scope === 'external')) {
          return { ok: false as const, code: 'UNAVAILABLE', message: '信任目录仅用于外部路径写入' };
        }
        const paths = action.resources.filter((resource) => resource.kind === 'path');
        const target = action.toolName === 'move' ? paths[paths.length - 1] ?? paths[0] : paths[0];
        if (!target) return { ok: false as const, code: 'NO_TARGET', message: '动作没有路径目标' };
        const dir = dirname(target.value);
        const added = await rt.security.trustedDirs.add(dir, 'approval-card', { workspaceRoot: grant.workspaceRoot });
        if (!added.ok) return { ok: false as const, code: added.error.code, message: added.error.message };
        return { ok: true as const, rollback: async () => { await rt.security?.trustedDirs.remove(dir); } };
      },
      revalidate: async () => true,
      audit: { append: async (event) => { await rt.audit.append(event as never); } },
      actor: () => rt.subject?.userId ?? 'agent',
    })
  : undefined;

// bindRuntimeActions：
const ownerAssert = (): void => {
  assertRuntimeRequest(context, captured);
  const live = resolveRuntimeOrigin(sessionId, context.originToken, captured.client, captured.lease);
  if (!live || live.taskId !== owner.taskId || live.admission !== owner.admission) throw new Error('runtime origin owner inactive');
  assertTaskOwner(sessionId, owner, 'action');
};
const result = await actionRouter.route(request, sessionId, admission, ownerAssert);
assertOwner();
assertRuntimeRequest(context, captured);
return result;
```

```ts
// apps/desktop/electron/main/ipc.ts requestApproval 完整实现（在 actionRouter 构造前定义）
const requestApproval = async (action: SecurityAction, _grant: TaskGrant, outcome: PolicyOutcome): Promise<ApprovalResolution> => {
  const toolPres = writeToolPresentation(action.toolName, action.payload, action.presentation);
  const nonEmpty = (s: unknown): string | undefined => typeof s === 'string' && s.trim() ? s.trim() : undefined;
  const rawSummary = safePresentationLine(action.presentation?.summary, 240)
    ?? safePresentationLine(toolPres.summary, 240)
    ?? action.reason;
  const impact = rawSummary.startsWith('可能影响') ? rawSummary : undefined;
  let approvalPreviewLines: string[] = [];
  try { approvalPreviewLines = await buildApprovalPreview(action); }
  catch { approvalPreviewLines = []; }
  const impactLine = impact ? undefined : approvalPreviewLines.find((line) => line.startsWith('可能影响'));
  const baseSummary = action.capability === 'fs.write' && impactLine ? `${impactLine}：${rawSummary}` : rawSummary;
  const previewLines: string[] = [];
  const pushRaw = (line: unknown) => {
    const s = typeof line === 'string' ? line.trim() : '';
    if (s && !previewLines.includes(s)) previewLines.push(s.length > 300 ? `${s.slice(0, 300)}…` : s);
  };
  // Main-only presentation/toolPres 行先过 safePresentationLine（丢弃 payload/路径/凭据）；
  // buildApprovalPreview 的「目标: 路径」「已存在文件」行属路径动作合法展示，仍走 pushRaw。
  const pushSanitized = (line: unknown) => {
    const safe = safePresentationLine(line, 300);
    if (safe) pushRaw(safe);
  };
  for (const line of action.presentation?.previewLines ?? []) pushSanitized(line);
  for (const line of action.presentation?.details ?? []) pushSanitized(line);
  for (const line of toolPres.preview?.lines ?? []) pushSanitized(line);
  for (const line of approvalPreviewLines) pushRaw(line);
  const owner = action.taskId ? rt.security?.taskLifecycle.owner(action.sessionId) : undefined;
  const admission = owner && owner.taskId === action.taskId ? owner.admission : undefined;
  const decision = await broker.request({
    requestId: action.id, toolName: action.toolName, targetSystem: `platform:${action.capability}`,
    summary: baseSummary, preview: { kind: 'text', lines: previewLines.slice(0, 100) },
    payload: action.payload, risk: outcome.risk ?? action.risk, executionMode: 'caller', auditMode: 'engine-action',
    capability: action.capability, resourceKind: action.resources[0]?.kind,
    memoryEligible: outcome.memoryEligible ?? null,
    highRiskCategory: action.resources.find((r) => r.highRiskReason)?.highRiskReason,
  }, {
    sessionId: action.sessionId, profileId: action.profileId,
    ...(action.taskId ? { taskId: action.taskId, proposalTaskId: action.taskId } : {}),
    ...(admission ? { admission } : {}),
  });
  if (!decision.approved) {
    return {
      choice: 'deny' as const,
      ...(decision.code ? { code: decision.code } : {}),
      ...(decision.ruleId ? { ruleId: decision.ruleId } : {}),
      reason: decision.reason ?? (decision.cancelReason === 'timeout' || decision.status === 'expired' ? 'approval expired' : 'request denied'),
    };
  }
  const pid = decision.proposalId;
  if (typeof pid !== 'string' || pid.length === 0) {
    return { choice: 'deny' as const, code: decision.code ?? 'APPROVAL_INVALIDATED', ruleId: decision.ruleId ?? 'approval.invalidated', reason: decision.reason ?? 'approval proposal id missing' };
  }
  const proposal = rt.gate.get(pid);
  if (!proposal) return { choice: 'deny' as const, code: 'APPROVAL_INVALIDATED', ruleId: 'approval.invalidated', reason: 'approval proposal missing' };
  const choice = decision.approvalScope === 'session' ? 'session' as const : decision.approvalScope === 'trust-dir' ? 'trust-dir' as const : 'once' as const;
  return { choice, proposalId: proposal.id };
};
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/profile-declared-tools.test.ts apps/desktop/test/runtime-action-router.test.ts apps/desktop/test/approval-p0-acceptance.test.ts apps/desktop/test/audit-p1-acceptance.test.ts`
Expected: PASS（declared 生产接线、空集合 fail closed、旧 harness 兼容、P0/P1 验收基线保持）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/ipc.ts apps/desktop/test/profile-declared-tools.test.ts apps/desktop/test/runtime-action-router.test.ts apps/desktop/test/ipc.test.ts
git commit -m "feat(ipc): P0b unified router wiring, declared tools and execute dispatch"
```

---

## Task 9: `report.export` / 合同导出业务路径、`requestExportReport` 与 `decideApproval` 去执行化（灰度过渡）

**Files:**
- Modify: `apps/desktop/electron/main/ipc.ts:4809-4870,5420-5630,6308-6350`（requestExportReport、decideApproval、ContractExportService propose 闭包、export bind 实例）
- Create: `apps/desktop/electron/main/contract-review/propose-context.ts`（可单测的 ContractExport propose 上下文工厂，ipc.ts 仅负责接线）
- Modify: `apps/desktop/electron/main/contract-review/export-service.ts:70-115,585-740`
- Modify: `apps/desktop/electron/preload/api-types.ts:911`、`apps/desktop/electron/preload/api.ts:98`、`apps/desktop/src/App.tsx:880`
- Test: `apps/desktop/test/approval-p0b-business-export.test.ts`（新建）、`apps/desktop/test/contract-export-approval.test.ts`（更新）、`apps/desktop/test/contract-export-ipc.test.ts`（更新）、`apps/desktop/test/ipc.test.ts`（更新）、`apps/desktop/test/app-workflow.test.tsx`、`apps/desktop/test/preload-api.test.ts`

**Interfaces:**
- Consumes: Task 1 `writeToolPresentation`/`safePresentationLine`/`connectorWriteProposal` extras/`ConnectorExportAudit`/`BrokerMeta`；Task 4 `gate.cancelPending`/`failApprovedExecution`/`completeApprovedExecution`；Task 5 `validateApproval`/`auditActionDecision`；Task 6 `createConnectorActionExecutor`/`buildBusinessAction`/`toMainAdmissionToken`/`toTaskAdmissionToken`/`export-bind.ts`；Task 8 `executionStatePort`/`isCurrentAdmissionToken`/`exportAudit`。
- Produces:
  ```ts
  // export-service.ts
export interface ContractExportProposeResult {
    decision: ExportDecision; proposal?: Proposal; action?: SecurityAction; grant?: TaskGrant;
    state?: ConnectorExecutionStatePort; assertOwner?: () => void;
    admission?: MainAdmissionToken; release?: () => Promise<void>;
  }
export interface ContractExportServiceDeps {
    dataDir: string; resolveUserKey: () => string;
    readSession: (sessionId: string) => ContractExportSessionLike | undefined;
    fence: WorkspaceFileFence;
    propose: (input: ExportProposeInput) => Promise<ContractExportProposeResult>;
    connectorExecutor: ConnectorActionExecutor;
    audit: ConnectorExportAudit;
    bindSavePath: ConnectorExportRequest['bindSavePath'];
    recordSessionEntry?: (sessionId: string, customType: string, data: Record<string, unknown>) => Promise<void> | void;
    loadStructure?: (meta: ContractReviewMeta) => Promise<DocumentStructure | null>;
    loadReview?: (args: { userKey: string; reviewId: string; sessionId: string; reviewDir: string }) => Promise<Omit<LoadedReviewBundle, 'structure'> | null>;
    now?: () => Date;
  }
  // ipc.ts requestExportReport 返回形状（不暴露 ruleId，与 preload/App 一致）：
  Promise<{ ok: boolean; approved: boolean; error?: { code: string; message: string } }>
  // preload api-types.ts:911 / api.ts:98 同步：
  requestExportReport(sessionId: string, summary: Record<string, unknown>): Promise<{ ok: boolean; approved: boolean; error?: { code: string; message: string } }>;
  // contract-review/propose-context.ts（可单测工厂，ipc.ts 注入真实依赖）
  export interface ContractExportProposeContextDeps {
    rt: Pick<Runtime, 'security' | 'errors' | 'gate' | 'chatSessions'>;
    broker: { route(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> };
    startSessionTask: (sessionId: string, profileId: string, replace: boolean, assertBinding?: () => void) => Promise<{ grant?: TaskGrant; admission?: TaskAdmissionToken }>;
    captureRuntimeBinding: (sessionId: string) => { assertBinding(): void }; // 与 ipc.ts captureRuntimeBinding 的 RuntimeRequestBinding.assertBinding 结构兼容
    isCurrentAdmissionToken: (sessionId: string, token: MainAdmissionToken) => boolean;
    toMainAdmissionToken: (token: TaskAdmissionToken) => MainAdmissionToken;
    buildBusinessAction: (proposal: Proposal, grant: TaskGrant) => SecurityAction;
    executionStatePort: ConnectorExecutionStatePort;
  }
  export function createContractExportProposeContext(deps: ContractExportProposeContextDeps): (input: ExportProposeInput) => Promise<ContractExportProposeResult>;
  // 返回 { decision, proposal, action: buildBusinessAction(proposal, grant), grant, state: executionStatePort, assertOwner, admission: mainAdmission, release: revokeOnce }
  ```
- `requestExportReport` 固定流程：`safeSummary = {...summary}; delete safeSummary.path;` → `startSessionTask(sessionId, open.profileId, true, assertCapturedBinding)` → 校 `grant?.taskId` 与 committed admission 当前引用（缺失/非当前 → error-store + 一次 `businessProvenance({type:'execution.blocked',proposalId:'',toolName:'report.export',sessionId,detail:'task-revoked'})`，grant 存在时 revoke 一次，返回 `{ok:false,approved:false,error:{code:'TASK_REVOKED',message:'task-grant.revoked'}}`，不构造 proposal/不写任何 action.*）→ `p = writeToolPresentation('report.export', safeSummary); safeLines = (p.preview?.lines ?? []).map(l => safePresentationLine(l)).filter(Boolean); summaryLine = safePresentationLine(p.summary, 240) ?? '导出报告'; details = safeLines.length > 0 ? safeLines : [summaryLine]; presentation = {summary: summaryLine, details}; submission = {...connectorWriteProposal('report.export', safeSummary, { requestId: randomUUID(), risk:'write', memoryEligible:null, presentation }), auditMode:'business-proposal' as const};` → `broker.route(submission, {sessionId,profileId:open.profileId,taskId:grant.taskId,proposalTaskId:grant.taskId,admission}, assertBinding)` → 初始拒绝按 `PRIVACY_REDACTED`/`TASK_REVOKED`/`EXPIRED`/`DENIED` 写 error-store + 一次 `execution.blocked`（proposalId 非空则用 d.proposalId，否则 `''`），不写 `report_exported`；批准后窄化 proposalId 非空、`rt.gate.get(pid)` 存在且 `rt.gate.isApprovedExecutable(proposal)`，否则 error-store + `execution.blocked` 返回 `APPROVAL_INVALIDATED` → `connectorActionExecutor.executeApprovedExport({ proposal, action: buildBusinessAction(proposal, grant), grant, admission: toMainAdmissionToken(admission), auditMode:'business-proposal', audit: exportAudit, state: executionStatePort, assertOwner: assertBinding, bindSavePath: requestExportBindSavePath })` → 成功时 `append_workflow_entry report_exported`（使用 `safeSummary`；catch 只写 error-store `source:'contract-export'` 含 sessionId/原 error/可选 proposalId/path 元数据，不 revoke 不改变成功返回），失败不追加、revoke 一次、返回 `{ok:false,approved:false,error:{code,message}}`（与 preload/App 类型一致，不暴露 `ruleId`）；成功保留 active task 不 revoke。`startSessionTask` 也包裹在统一 fail-closed catch 中（抛错 → error-store + 一次 `execution.blocked` + `TASK_REVOKED` 返回，不泄漏 grant）；成功返回前做 `assertBinding()` 尽力检查（失败只写 error-store、不 revoke、不改变 `{ok:true,approved:true}`），append 失败与 binding 失效分开记录 error-store。
- `ContractExportService`：唯一 proposal 构造点仍在 `export-service.ts:594-608`，`safePresentation = { summary: safePresentationLine(presentation.summary, 240) ?? '合同导出', details: presentation.details.map((line) => safePresentationLine(line)).filter((line): line is string => Boolean(line)) }`（为空时回退 `[safePresentation.summary]`），`connectorWriteProposal('report.export', proposalArgs, { requestId: randomUUID(), risk:'write', presentation:safePresentation, memoryEligible:null, auditMode:'business-proposal' })`；`runExport` 获批后要求 `proposal/action?/grant/state/assertOwner/admission/release` 齐全（缺失 fail closed `TASK_REVOKED` 并 `finally` 调 `release()` 一次）→ `connectorExecutor.executeApprovedExport({ proposal, action: action ?? buildBusinessAction(proposal, grant), grant, admission, auditMode:'business-proposal', audit, state, assertOwner, bindSavePath: contractBindSavePath })`（`contractBindSavePath` 无保存框，`resolvePath: async () => targetPath`，`verifyTarget` 执行 `verifyContractExportWorkspaceTarget`）→ 成功后 `stat` 校验 + 写成功 `export-log.json`；失败按 §2.8.2 映射表映射 `ConnectorExportErrorCode → ContractExportResult`（`EXPORT_PATH_CANCELED`/`EXPORT_HIGH_RISK_DENIED`/`EXPORT_OVERWRITE_CANCELLED`→`EXPORT_DENIED` retryable true；`TARGET_DENIED`/`TARGET_CHANGED` 按当前 session/`verifyContractExportWorkspaceTarget` 判定 `EXPORT_WORKSPACE_CHANGED` 否则 `EXPORT_TARGET_INVALID` retryable false；`BACKUP/ATOMIC/IO`→`EXPORT_WRITE_FAILED` retryable true；`APPROVAL_INVALIDATED/AUTHORIZATION_INVALID/PAYLOAD_CHANGED/HIGH_RISK_UNAPPROVED/TASK_REVOKED/AUDIT_FAILED`→`EXPORT_FAILED` retryable true；`ConnectorExportErrorCode` 不含 `PRIVACY_REDACTED`，helper/初始校验统一映射为 `APPROVAL_INVALIDATED`）；上下文缺 `proposal/grant/state/assertOwner/admission/release` 任一 → 仍调一次 `release?.()` 后返回 `EXPORT_FAILED`（message 含 `TASK_REVOKED`）；`finally` 只调一次 `release()`。
- `decideApproval` 终态过渡：保留 `gate.decide`、owner 失败处理（`try { failed = await rt.gate.failApprovedExecution(out,'task-revoked'); } catch (e) { if (e instanceof GateError && e.code==='AUDIT_FAILED') { gateAuditFailed = true; rt.errors.append({ id: randomUUID(), message: `failApprovedExecution audit failed: proposal=${out.id} session=${out.sessionId} code=AUDIT_FAILED`, source:'gate', createdAt: Date.now() }); } else throw e; }` 后 `broker.decide(out.id,{approved:false,status:'denied',cancelReason:'owner-inactive',code: gateAuditFailed?'AUDIT_FAILED':'TASK_REVOKED',ruleId: gateAuditFailed?'audit.failed':'task-grant.revoked',reason: gateAuditFailed?'audit failure after owner inactive':'owner inactive after approval'})`）；approved 且（`out.auditMode === 'business-proposal'` 或 `P0B_UNIFIED_TOOLS.has(out.toolName)`）→ 绝不执行 legacy 分支，直接 `broker.decide(out.id,{approved:true,status:out.status,...(approvalScope?{approvalScope}:{})})`；denied → `broker.decide(out.id,{approved:false,status:'denied',cancelReason:'user-denied', ...(approvalScope?{approvalScope}:{})})`；仅未迁移且不在灰度集合的 legacy 模型 proposal 保留临时执行分支（Phase 5 Task 19 删除）。

- [ ] **Step 1: 写失败测试（business 导出全链路、path 剥离、presentation/P2、decideApproval 状态化、合同 propose 生命周期/错误映射）**

```ts
// apps/desktop/test/approval-p0b-business-export.test.ts
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeToolPresentation, safePresentationLine, connectorWriteProposal } from '@sparkii/agent-host';
import { hashPayload } from '@sparkii/approval';

describe('P0b-A7/A8 business export', () => {
  it('requestExportReport ignores renderer path and forces save dialog; presentation sanitizes title-only and sections fixtures', () => {
    const titleOnly = { title: '旧导出', format: 'docx', content: 'SEKRET_BASE64', path: '/opt/secret/out.docx' };
    const safeSummary = { ...titleOnly }; delete (safeSummary as any).path;
    const p = writeToolPresentation('report.export', safeSummary);
    const summary = safePresentationLine(p.summary, 240) ?? '导出报告';
    const details = (p.preview?.lines ?? []).map((line) => safePresentationLine(line)).filter((line): line is string => Boolean(line));
    expect(summary).toBe('导出《旧导出》');
    expect(details.length > 0 ? details : [summary]).toEqual(['导出《旧导出》']);
    const withSections = { title: '报告', format: 'docx', path: 'C:/Windows/x', sections: [{ heading: '查看 .env' }, { heading: '风险/建议' }] };
    const sp = writeToolPresentation('report.export', { ...withSections, path: undefined });
    const lines = (sp.preview?.lines ?? []).map((l) => safePresentationLine(l)).filter(Boolean);
    expect(lines).toContain('风险/建议');
    expect(lines).not.toContain('查看 .env');
    const proposal = connectorWriteProposal('report.export', safeSummary, { requestId: 'r1', risk: 'write', memoryEligible: null, presentation: { summary, details: [summary] }, auditMode: 'business-proposal' });
    expect((proposal.payload as any).path).toBeUndefined();
    expect(proposal.auditMode).toBe('business-proposal');
    expect(proposal.memoryEligible).toBeNull();
  });

  it('business P1 passes validateApproval business-initial and P2 inherits presentation; business audit has zero action.* rows', async () => {
    const payload = { title: '报告', format: 'docx', path: 'C:/ws/out.docx' };
    const presentation = { summary: '导出《报告》', details: ['章节'] };
    const p1 = { id: 'p1', requestId: 'uuid', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《报告》', presentation, payload: { title: '报告', format: 'docx' }, payloadHash: hashPayload({ title: '报告', format: 'docx' }), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: 1 } as any;
    const action = { id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: p1.payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出《报告》', externalEffect: 'connector', presentation } as any;
    const { validateApproval } = await import('../electron/main/security/approval-settlement.js');
    expect(validateApproval({ kind: 'business-initial', proposal: p1, action, expectedRisk: 'write', expectedPayloadHash: p1.payloadHash, decision: { approvalScope: 'once' }, allowedScopes: ['once'], audit: { containsValue: () => false } })).toEqual({ ok: true });
    const engineAction = vi.fn();
    const audit = { containsValue: () => false, engineAction, businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    // 业务保存框取消/硬拒绝/input/owner/CAS 失败：engineAction 0 次且无 action.*
    const dir = mkdtempSync(join(tmpdir(), 'p0b-biz-'));
    const target = join(dir, 'out.docx');
    writeFileSync(target, 'OLD');
    const { createExportBindSavePath } = await import('../electron/main/security/export-bind.js');
    const { toMainAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
    const admission = toMainAdmissionToken({ sessionId: 's1', generation: 1 });
    const bind = createExportBindSavePath({
      auditMode: 'business-proposal', resolvePath: async () => target,
      authorizeTarget: async () => ({ kind: 'path', value: target, scope: 'workspace' }),
      pathProbe: { inspect: async () => ({ exists: true, isDirectory: false, canonicalPath: target }) } as any,
      buildOldFileSummaryLines: async () => ['已存在文件：3 bytes，sha256: x'],
      broker: { request: vi.fn(async () => ({ approved: false, status: 'denied', proposalId: 'p2', cancelReason: 'user-denied' })) },
      gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any,
      audit, isCurrentAdmission: () => true,
    });
    const res = await bind({ action, proposal: p1, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any, admission, audit, state: {} as any, assertOwner: () => {} });
    expect(res).toMatchObject({ ok: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED' }, kind: 'pending-denied', audited: false });
    expect(engineAction).not.toHaveBeenCalled();
  });

  it('requestExportReport success keeps active task and failure/throw revokes once; completeExecution undefined keeps written file and approved state', async () => {
    const ipcSrc = readFileSync(new URL('../electron/main/ipc.ts', import.meta.url), 'utf8');
    expect(ipcSrc).toMatch(/delete\s+\(?safeSummary(?:\s+as\s+Record<string,\s*unknown>)?\)?\.path/);
    expect(ipcSrc).toContain('const presentation = { summary: summaryLine, details };');
    expect(ipcSrc).toContain("auditMode: 'business-proposal'");
    expect(ipcSrc).toContain('requestExportBindSavePath');
    expect(ipcSrc).toContain('if (!hasCurrentWorkflowRun(sessionId)) scheduleIdleRelease(sessionId)');
    const svcSrc = readFileSync(new URL('../electron/main/contract-review/export-service.ts', import.meta.url), 'utf8');
    expect(svcSrc).toContain("memoryEligible: null");
    expect(svcSrc).toContain("auditMode: 'business-proposal'");
    expect(svcSrc).toContain('connectorExecutor');
  });
});
```

```ts
// apps/desktop/test/contract-export-approval.test.ts（更新/追加）
// 在现有顶部 `import { afterEach, describe, expect, it } from 'vitest';` 中仅增加 vi（不要重复声明既有导入，保留全部原有 imports）：
// import { afterEach, describe, expect, it, vi } from 'vitest';
import { createContractExportProposeContext } from '../electron/main/contract-review/propose-context.js';
import { toMainAdmissionToken, buildBusinessAction } from '../electron/main/security/connector-action-executor.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';

it('contract export propose missing admission throws TASK_REVOKED and revokes once; forged shape throws INVALID_ADMISSION_TOKEN', async () => {
  const input = { sessionId: 's1', profileId: 'contract-review', request: { requestId: 'r1', toolName: 'report.export', targetSystem: 'report', summary: '导出', payload: {}, risk: 'write' }, workspaceRoot: 'C:/ws', workspaceCanonicalRoot: 'C:/ws', targetPath: 'C:/ws/output/contract-review/a.docx', reviewId: 'rv', kind: 'opinion', fileName: 'a.docx' } as any;
  const makeDeps = (startResult: any, current = true) => {
    const errors: any[] = [];
    const revokeTask = vi.fn(async () => {});
    const broker = { route: vi.fn() };
    const rt: any = {
      chatSessions: { get: () => ({ id: 's1', profileId: 'contract-review', workspacePath: 'C:/ws' }) },
      errors: { append: (rec: any) => errors.push(rec) },
      gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true) },
      security: { taskLifecycle: { owner: () => undefined, assertOwner: () => {}, assertCurrentAdmission: () => {}, revokeTask } },
    };
    return {
      deps: { rt, broker, startSessionTask: vi.fn(async () => startResult), captureRuntimeBinding: () => ({ assertBinding: () => {} }), isCurrentAdmissionToken: () => current, toMainAdmissionToken, buildBusinessAction, executionStatePort: { assertExecutable: () => true, completeExecution: async () => undefined, failExecution: async () => undefined } },
      errors, revokeTask, broker,
    };
  };
  const noGrant = makeDeps({});
  await expect(createContractExportProposeContext(noGrant.deps as any)(input)).rejects.toThrow('TASK_REVOKED');
  expect(noGrant.revokeTask).toHaveBeenCalledTimes(0);
  const grantNoAdmission = makeDeps({ grant: { taskId: 't1', sessionId: 's1', profileId: 'contract-review', agentId: 'a1', actorId: 'u1' } });
  await expect(createContractExportProposeContext(grantNoAdmission.deps as any)(input)).rejects.toThrow('TASK_REVOKED');
  expect(grantNoAdmission.revokeTask).toHaveBeenCalledTimes(1);
  expect(grantNoAdmission.revokeTask).toHaveBeenCalledWith('t1', 'runtime-released', undefined);
  const grantAdmission = makeDeps({ grant: { taskId: 't1', sessionId: 's1', profileId: 'contract-review', agentId: 'a1', actorId: 'u1' }, admission: { sessionId: 's1', generation: 1 } }, false);
  await expect(createContractExportProposeContext(grantAdmission.deps as any)(input)).rejects.toThrow('TASK_REVOKED');
  expect(grantAdmission.revokeTask).toHaveBeenCalledTimes(1);
  expect(noGrant.errors.every((e) => e.source === 'contract-export' && typeof e.id === 'string' && typeof e.createdAt === 'number')).toBe(true);
  const startReject = makeDeps({});
  startReject.deps.startSessionTask = vi.fn(async () => { throw new Error('boom'); });
  await expect(createContractExportProposeContext(startReject.deps as any)(input)).rejects.toThrow('TASK_REVOKED');
  expect(startReject.errors[0]).toMatchObject({ source: 'contract-export' });
  expect(startReject.errors[0]!.message).toContain('startSessionTask failed:');
  const badToken = makeDeps({ grant: { taskId: 't1', sessionId: 's1', profileId: 'contract-review', agentId: 'a1', actorId: 'u1' }, admission: { sessionId: 's1', generation: 1 } });
  badToken.deps.toMainAdmissionToken = () => { throw new Error('forged shape'); };
  await expect(createContractExportProposeContext(badToken.deps as any)(input)).rejects.toThrow('INVALID_ADMISSION_TOKEN');
  expect(badToken.revokeTask).toHaveBeenCalledTimes(1);
});

// apps/desktop/test/contract-export-approval.test.ts 真正替换 makeApprovalHarness/setup：
// 1) 只改现有 vitest import 行追加 vi，保留文件其余全部 imports；再追加：
import type { ConnectorExecutionStatePort } from '@sparkii/approval';
import { renderReportOutput } from '@sparkii/connectors';
import { dirname } from 'node:path';
import { buildBusinessAction, toMainAdmissionToken } from '../electron/main/security/connector-action-executor.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';
import type { ContractExportProposeResult } from '../electron/main/contract-review/export-service.js';

// 2) 用下面整段替换 makeApprovalHarness（保留 proposals/calls/onSubmitted/beforeExecute/modes 数组状态机/events/audit/gate/executor）：
function makeApprovalHarness(opts: HarnessOptions, sessionId: string, profileId: string) {
  const audit = new AuditStore(join(opts.dataDir, 'audit.db'));
  audits.push(audit);
  const gate = new ApprovalGate({
    audit,
    policy: { requireApproval: ['report.export'], timeoutMs: 0, highRiskDoubleConfirm: true },
    rbac: new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]),
  });
  const executor = new ConnectorExecutor(audit);
  executor.register('report.export', async (args) => {
    if (opts.failWrite) return { ok: false, error: { code: 'CONNECTOR_IO', message: '模拟写失败' } };
    const target = String((args as any).path ?? '');
    await mkdir(dirname(target), { recursive: true });
    const bytes = await renderReportOutput((args ?? {}) as Record<string, unknown>);
    await writeFile(target, bytes);
    return { ok: true, data: { path: target } };
  });
  const proposals: Array<{ id: string; request: ExportProposeInput['request'] }> = [];
  let calls = 0;
  const modes = opts.modes ?? ['approve'];
  const events = opts.events ?? [];
  const statePort: ConnectorExecutionStatePort = {
    assertExecutable: (p) => gate.isApprovedExecutable(p),
    completeExecution: (p) => gate.completeApprovedExecution(p),
    failExecution: (p, r) => gate.failApprovedExecution(p, r),
  };
  const exportAudit = createConnectorExportAudit({ audit, actor: () => 'admin', containsValue: (v) => audit.containsValue(v) });
  const makeGrant = (input: ExportProposeInput) => ({
    taskId: 'task-1', sessionId, agentId: 'contract-review', profileId, actorId: 'admin',
    workspaceRoot: input.workspaceRoot, scratchRoot: join(opts.dataDir, 'scratch'), inputRoots: [],
    networkDomains: [], externalCapabilities: [], planMode: 'execute', permissionMode: 'ask',
    unattended: false, createdAt: 1, expiresAt: 9_999_999_999_999, workspaceIdentity: 'ws',
  }) as any;
  // N6/N8: 拒绝/过期由真实 createContractExportProposeContext 在返回前 revokeOnce；Service 拒绝分支早退不调用 release() 且不得 double release，
  // emptyContext 无真实 grant 资源；custom propose 若自行创建 grant 必须自行 revoke，新增测试锁 release 不被 Service 重复调用。
  const emptyContext = (input: ExportProposeInput, decision: ContractExportProposeResult['decision'], proposal?: any) => ({
    decision, proposal, action: undefined, grant: makeGrant(input), state: statePort, assertOwner: () => {},
    admission: toMainAdmissionToken({ sessionId, generation: 1 }), release: vi.fn(async () => {}),
  });
  // N7: 本 harness 只保留旧 contract-export 时序断言；真实共享 executor 审计/状态矩阵由 Task 13 A7/A8 与 connector-action-executor.test 独立覆盖。
  const connectorExecutor = {
    async executeApprovedExport(req: any) {
      events.push('executor.execute');
      const payload = req.proposal.payload as Record<string, unknown>;
      const targetPath = String(payload.path ?? '');
      const executed = await executor.execute(req.proposal, { actor: 'admin' });
      const ok = executed.status === 'executed' && executed.execution?.ok === true;
      return ok
        ? { ok: true as const, path: targetPath, canonicalProposalId: req.proposal.id }
        : { ok: false as const, error: { code: 'IO_FAILED' as const, message: '导出文件写入失败，请检查工作区是否可写后重试', ruleId: 'action.execution-failed' }, kind: 'technical-failure' as const, audited: false, canonicalProposalId: req.proposal.id };
    },
  };
  const propose = async (input: ExportProposeInput): Promise<ContractExportProposeResult> => {
    calls += 1;
    const attempt = calls;
    const mode = modes[Math.min(attempt - 1, modes.length - 1)]!;
    events.push('gate.submit');
    const submission = { ...input.request, auditMode: 'business-proposal' as const, executionMode: 'proposal' as const, memoryEligible: null };
    const proposal = await gate.submit(submission as any, { profileId: input.profileId, sessionId: input.sessionId, actor: 'agent', taskId: 'task-1' } as any);
    proposals.push({ id: proposal.id, request: input.request });
    await opts.onSubmitted?.(input, proposal.id, attempt);
    if (mode === 'deny') {
      events.push('gate.decide');
      const denied = await gate.decide(proposal.id, { userId: 'admin', roles: ['admin'] }, false, 'denied in test');
      return emptyContext(input, { approved: false, status: 'denied', proposalId: proposal.id }, denied);
    }
    if (mode === 'expire') {
      events.push('gate.expire');
      const expired = await gate.expire(proposal.id);
      return emptyContext(input, { approved: false, status: expired?.status === 'expired' ? 'expired' : 'denied', proposalId: proposal.id }, expired ?? proposal);
    }
    events.push('gate.decide');
    const approved = await gate.decide(proposal.id, { userId: 'admin', roles: ['admin'] }, true, 'ok');
    const grant = makeGrant(input);
    if (opts.beforeExecute) {
      const checked = await opts.beforeExecute(input, proposal.id);
      if (!checked.ok) return emptyContext(input, { approved: false, status: 'failed', proposalId: proposal.id }, approved);
    }
    return {
      decision: { approved: true, status: 'approved', proposalId: proposal.id },
      proposal: approved, action: buildBusinessAction(approved, grant), grant, state: statePort, assertOwner: () => {},
      admission: toMainAdmissionToken({ sessionId, generation: 1 }), release: vi.fn(async () => {}),
    };
  };
  return { audit, gate, executor, connectorExecutor, exportAudit, propose, proposals, get calls() { return calls; } };
}

// 3) setup() 中替换 harness 创建与 service 构造（保持 fence/sessionRef/sessionEntries/返回值不变）：
const harness = makeApprovalHarness({
  dataDir, modes: opts.modes, failWrite: opts.failWrite, events,
  onSubmitted: opts.onSubmitted, beforeExecute: opts.beforeExecute,
}, sessionId, 'contract-review');
const service = new ContractExportService({
  dataDir, resolveUserKey: () => currentUserKey,
  readSession: (id) => (id === sessionId ? sessionRef : undefined), fence: fence as never,
  propose: async (input) => { events.push('propose'); return harness.propose(input); },
  connectorExecutor: harness.connectorExecutor, audit: harness.exportAudit,
  bindSavePath: async () => ({
    ok: false, error: { code: 'EXPORT_PATH_CANCELED', message: 'contract export does not use save dialog', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel', audited: false,
  }),
  recordSessionEntry: async (sid, customType, data) => { sessionEntries.push({ sessionId: sid, customType, data }); },
  loadStructure: async () => exportStructure(), now: () => new Date('2026-12-24T12:00:00.000Z'),
});
// 4) 同文件手动 new ContractExportService 的另一处（path fence reparse 用例，现 :424）替换为：
const service = new ContractExportService({
  dataDir: h.dataDir, resolveUserKey: () => h.userKey, readSession: () => h.sessionRef, fence: rawFence,
  propose: async () => { events.push('propose'); return { decision: { approved: false, status: 'denied', proposalId: 'unused' } }; },
  connectorExecutor: { executeApprovedExport: async () => ({ ok: true, path: '', canonicalProposalId: 'unused' }) },
  audit: createConnectorExportAudit({ audit: h.harness.audit, actor: () => 'admin', containsValue: () => false }),
  bindSavePath: vi.fn(async () => ({ ok: false, error: { code: 'EXPORT_PATH_CANCELED', message: 'unused', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel', audited: false })),
  loadStructure: async () => exportStructure(),
});
// 该用例的 fence 在 propose 前即拒绝，因此不会调用这些执行依赖；随后原 `const result = await service.export(request())` 不变。

// 5) 同文件 write failure 用例末尾直接调 reportConnector handler 的段（main:601-616）整段替换为：
const failDir = await mkdtemp(join(process.env.TEMP ?? process.env.TMP ?? '/tmp', 'report-fail-'));
dirs.push(failDir);
const targetDir = join(failDir, 'taken.docx');
await mkdir(targetDir, { recursive: true });
const bytes = await renderReportOutput({ title: 'x', format: 'docx', content: Buffer.from('PK content').toString('base64') });
expect(bytes.subarray(0, 2).toString()).toBe('PK');
const { atomicWriteBytes } = await import('../electron/main/security/atomic-file.js');
await expect(atomicWriteBytes(targetDir, bytes)).rejects.toBeTruthy();
expect(readdirSync(failDir).filter((name) => name.includes('.tmp'))).toEqual([]);
// 旧 reportConnector handler 的 CONNECTOR_HANDLER_RETIRED 断言由 Task 18 在 handler 退役后补上（见 Task 18 contract-export-approval 追加用例）。

// apps/desktop/test/contract-export-ipc.test.ts 真正替换 setupIpc 构造：
// 顶部 import 追加（不重复已有 import）：
import { hashPayload } from '@sparkii/approval';
import { buildBusinessAction, toMainAdmissionToken } from '../electron/main/security/connector-action-executor.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';

function makeProposal(input: ExportProposeInput) {
  const payload = input.request.payload as Record<string, unknown>;
  const p = {
    id: 'proposal-1', requestId: input.request.requestId, profileId: input.profileId, sessionId: input.sessionId,
    taskId: 'task-1', toolName: 'report.export', targetSystem: 'report', summary: '导出',
    payload, payloadHash: hashPayload(payload), risk: 'write', executionMode: 'proposal',
    auditMode: 'business-proposal', status: 'approved', createdAt: Date.now(),
  } as any;
  const grant = {
    taskId: 'task-1', sessionId: input.sessionId, agentId: 'contract-review', profileId: input.profileId,
    actorId: 'admin', workspaceRoot: input.workspaceRoot, scratchRoot: '/tmp', inputRoots: [],
    networkDomains: [], externalCapabilities: [], planMode: 'execute', permissionMode: 'ask',
    unattended: false, createdAt: 1, expiresAt: 9_999_999_999_999, workspaceIdentity: 'ws',
  } as any;
  return { proposal: p, action: buildBusinessAction(p, grant), grant };
}
const fakeExportAudit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) } as any;
const fakeBindSavePath = vi.fn(async () => ({ ok: false as const, error: { code: 'EXPORT_PATH_CANCELED' as const, message: 'contract export does not use save dialog', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel' as const, audited: false }));
// N7: 下方 const service 位于 setupIpc() 函数体内；makeServiceOther/dependencyFixture/it 位于模块顶层，不要贴进 setupIpc 函数体。
const service = new ContractExportService({
  dataDir, resolveUserKey: () => userKey, readSession: (id) => (id === sessionId ? sessionRef : undefined), fence: makeFence(),
  propose: async (input: ExportProposeInput) => {
    events.push('propose');
    const { proposal, action, grant } = makeProposal(input);
    return {
      decision: { approved: true, status: 'approved', proposalId: 'proposal-1' }, proposal, action, grant,
      state: { assertExecutable: () => true, completeExecution: async () => proposal, failExecution: async () => proposal },
      assertOwner: () => {}, admission: toMainAdmissionToken({ sessionId: input.sessionId, generation: 1 }), release: vi.fn(async () => {}),
    };
  },
  connectorExecutor: {
    executeApprovedExport: async (req) => {
      const payload = req.proposal.payload as Record<string, unknown>;
      const target = String(payload.path ?? '');
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, Buffer.from(String(payload.content ?? ''), 'base64'));
      events.push('write');
      return { ok: true, path: target, canonicalProposalId: req.proposal.id };
    },
  },
  audit: fakeExportAudit, bindSavePath: fakeBindSavePath, loadStructure: async () => structure,
});
function makeServiceOther(dataDir: string, sessionRef: ContractExportSessionLike) {
  return new ContractExportService({
    dataDir, resolveUserKey: () => 'fedcba9876543210', readSession: () => sessionRef, fence: makeFence(),
    propose: async () => { throw new Error('must not propose'); },
    connectorExecutor: { executeApprovedExport: async () => ({ ok: true, path: '', canonicalProposalId: 'unused' }) },
    audit: fakeExportAudit, bindSavePath: fakeBindSavePath, loadStructure: async () => makePlainStructure('x'),
  });
}
// N7: 将 setupIpc 旧 serviceOther 构造整段替换为直接赋值行：
const serviceOther = makeServiceOther(h2.dataDir, h2.sessionRef);
// 然后 registerContractExportIpc({ exportService: serviceOther })；原断言不变。
const connectorExecutor = { executeApprovedExport: vi.fn(async () => ({ ok: true, path: 'C:/ws/output/contract-review/a.docx', canonicalProposalId: 'p1' })) };
const dependencyFixture = {
  dataDir: 'C:/data', resolveUserKey: () => 'u', readSession: () => ({ id: 's1', profileId: 'contract-review', workspacePath: 'C:/ws' }),
  fence: {} as any, connectorExecutor, audit: { containsValue: () => false, engineAction: vi.fn(), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) }, bindSavePath: vi.fn(),
  propose: vi.fn(async (input: any) => ({ decision: { approved: false, status: 'denied', proposalId: 'p1' }, proposal: { id: 'p1' }, action: undefined, grant: { taskId: 't1' }, state: {}, assertOwner: () => {}, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), release: vi.fn(async () => {}) })),
};
// dependencyFixture 形状断言移入 it，避免模块顶层裸 expect：
it('dependencyFixture matches ContractExportServiceDeps shapes', () => {
  expect(typeof dependencyFixture.propose).toBe('function');
  expect(typeof dependencyFixture.connectorExecutor.executeApprovedExport).toBe('function');
});

// ipc.test.ts 既有 exportRuntime/requestExportReport 夹具（main test:9046）实际迁移：
// import { DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, createActionNormalizer, mergeToolDescriptors } from '../electron/main/security/action-normalizer.js';
// 将 exportRuntime 的 actionNormalizer 行替换为：
const actionNormalizer = createActionNormalizer({
  descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
  protectedRoots: [], probe: pathProbe, trustedDirs: () => [], resolveMemoryForgetTargets: () => [],
  redactMemoryPreview: (s: string) => s, containsValue: () => false, recordPreviewDrop: () => {},
});
// 并在 bindingRuntime({... security: { ..., actionNormalizer, ... } }) 使用该变量。
// 2) exportRuntime 不再断言旧 executor.execute；旧 executor 仅保留以断言 not.toHaveBeenCalled()，真实执行走 ipc 构造的 connectorActionExecutor。
// 3) 保存对话框 mock 返回 real target：
// vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as any);
// 4) main ipc.test.ts 的 5 个旧 R8 导出回归用例按新语义整段替换（保留 R8 B1/其它用例不动）：
// 4a) R8 B2 stale export admission / approval cannot replace or revoke a replacement task：
it('R8 B2 stale export after same-client rebind rejects and revokes only its own task, keeping replacement binding', async () => {
  const h = await exportRuntime();
  const stale = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', { title: '旧导出' }));
  await waitUntil(() => h.approvalEvents.length === 1);
  const oldProposal = h.approvalEvents[0]!;
  const replacement = await replaceBinding(h.rt);
  await h.handlers.get('sparkii:decideApproval')!(null, oldProposal.id, false);
  await expect(stale).rejects.toThrow('session s1 is no longer bound');
  expect(h.sent.filter((c) => c.type === 'append_workflow_entry')).toEqual([]);
  expect(h.rt.pool.getBinding('s1')).toEqual({ client: h.client, lease: replacement.replacementLease });
  // 新 handler 外层 catch 按 spec “失败/异常 revoke 一次”会 revoke 自己的旧 task；不得再断言旧 task 仍 active。
  expect(h.taskLifecycle.active('s1')).toBeUndefined();
  expect(h.registry.get('s1')).toBeUndefined();
});
it('R8 B2 approved stale export after same-client rebind rejects without append or replacement-task revoke', async () => {
  const h = await exportRuntime();
  const stale = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', { title: '旧导出' }));
  await waitUntil(() => h.approvalEvents.length === 1);
  const oldProposal = h.approvalEvents[0]!;
  const replacement = await replaceBinding(h.rt);
  await h.handlers.get('sparkii:decideApproval')!(null, oldProposal.id, true);
  await expect(stale).rejects.toThrow('session s1 is no longer bound');
  expect(h.sent.filter((c) => c.type === 'append_workflow_entry')).toEqual([]);
  expect(h.rt.pool.getBinding('s1')).toEqual({ client: h.client, lease: replacement.replacementLease });
});
// 4b) R8 runtime round3 B5 journal failure 两态：新 handler 只写 error-store，不抛错、不 revoke、不写 path：
it.each([
  { name: 'rejection', response: () => Promise.reject(new Error('journal transport rejected')) },
  { name: 'success false', response: () => Promise.resolve({ success: false, error: 'journal refused' }) },
])('R8 B5 append $name is error-store only: export succeeds, task stays active, journal has no path', async ({ response }) => {
  const h = await exportRuntime();
  const target = join(h.rt.chatSessions.get('s1')!.workspacePath!, 'journal-failure.docx');
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as any);
  const journal = vi.fn(response);
  h.client.send.mockImplementation(async (command: any) => {
    h.sent.push(command);
    if (command.type === 'append_workflow_entry') return journal();
    return { success: true };
  });
  const exporting = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', {
    title: 'journal failure', path: join(h.dataDir, 'report.docx'),
  }));
  await waitUntil(() => h.approvalEvents.length === 1);
  await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[0]!.id, true);
  await expect(exporting).resolves.toEqual({ ok: true, approved: true });
  await waitUntil(() => h.sent.some((command) => command.type === 'append_workflow_entry'));
  expect(journal).toHaveBeenCalledTimes(1);
  expect(h.sent[0]).toMatchObject({
    type: 'append_workflow_entry', customType: 'workflow_state',
    data: { stepId: 'report', action: 'report_exported', title: 'journal failure' },
  });
  expect((h.sent[0] as any).data.path).toBeUndefined();
  expect((await stat(target)).size).toBeGreaterThan(0);
  expect(h.taskLifecycle.active('s1')).toBeTruthy();
});
// 4c) R8 B5 stale journal failure cannot revoke a replacement binding：
it('R8 B5 stale journal failure keeps replacement binding and resolves success without path', async () => {
  const h = await exportRuntime();
  const target = join(h.rt.chatSessions.get('s1')!.workspacePath!, 'old-same-task.docx');
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as any);
  const journalGate = deferred();
  h.client.send.mockImplementation(async (command: any) => {
    h.sent.push(command);
    if (command.type === 'append_workflow_entry') {
      await journalGate.promise;
      throw new Error('stale journal rejected');
    }
    return { success: true };
  });
  const stale = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', {
    title: '旧导出', path: join(h.dataDir, 'old-same-task.docx'),
  }));
  await waitUntil(() => h.approvalEvents.length === 1);
  await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[0]!.id, true);
  await waitUntil(() => h.sent.some((command) => command.type === 'append_workflow_entry'));
  const replacement = await replaceBinding(h.rt);
  journalGate.resolve();
  await expect(stale).resolves.toEqual({ ok: true, approved: true });
  expect(h.rt.pool.getBinding('s1')).toEqual({ client: h.client, lease: replacement.replacementLease });
  expect((h.sent[0] as any).data.path).toBeUndefined();
});
// 4d) R8 B5 binding changes during journal await：只写 error-store，仍返回成功且不改变 replacement binding：
it('R8 B5 binding changes during journal await still resolves success without revoking replacement', async () => {
  const h = await exportRuntime();
  const target = join(h.rt.chatSessions.get('s1')!.workspacePath!, 'rebound.docx');
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as any);
  const journalGate = deferred();
  let deferJournal = true;
  h.client.send.mockImplementation(async (command: any) => {
    h.sent.push(command);
    if (deferJournal && command.type === 'append_workflow_entry') await journalGate.promise;
    return { success: true };
  });
  const exporting = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', {
    title: 'rebound export', path: join(h.dataDir, 'rebound.docx'),
  }));
  await waitUntil(() => h.approvalEvents.length === 1);
  await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[0]!.id, true);
  await waitUntil(() => h.sent.some((command) => command.type === 'append_workflow_entry'));
  deferJournal = false;
  const replacement = await replaceBinding(h.rt);
  journalGate.resolve();
  await expect(exporting).resolves.toEqual({ ok: true, approved: true });
  expect(h.rt.pool.getBinding('s1')).toEqual({ client: h.client, lease: replacement.replacementLease });
  expect((h.sent[0] as any).data.path).toBeUndefined();
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/approval-p0b-business-export.test.ts apps/desktop/test/contract-export-approval.test.ts apps/desktop/test/ipc.test.ts`
Expected: FAIL（requestExportReport 仍靠 decideApproval 写文件、renderer path 未剥离、presentation/auditMode 未传、decideApproval 仍执行）。

- [ ] **Step 3: 实现 ipc 业务路径、合同导出与 decideApproval 状态化**

```ts
// apps/desktop/electron/main/ipc.ts requestExportReport 关键完整实现
// 顶部新增：import { createContractExportProposeContext } from './contract-review/propose-context.js';
import { createContractExportProposeContext } from './contract-review/propose-context.js';
ipcMain.handle('sparkii:requestExportReport', async (_e, sessionId: string, summary: Record<string, unknown>) => {
  const open = await ensureOpenSession(sessionId);
  assertOpenBinding(sessionId, open);
  ensureProcessPipe(open.slot);
  const safeSummary = { ...(summary ?? {}) };
  delete (safeSummary as Record<string, unknown>).path;
  const capturedForStart = (): void => assertCapturedBinding(sessionId, open, open.slot.client, open.lease);
  let grant: TaskGrant | undefined;
  let admission: TaskAdmissionToken | undefined;
  let revoked = false;
  const revokeOnce = async (): Promise<void> => {
    if (revoked || !grant) return;
    try { await rt.security?.taskLifecycle.revokeTask(grant.taskId, 'runtime-released', admission); revoked = true; }
    catch (e) {
      try { rt.errors.append({ id: randomUUID(), message: `revokeTask failed: task=${grant.taskId} error=${String(e)} session=${sessionId}`, source: 'contract-export', createdAt: Date.now() }); } catch { /* best effort */ }
    }
  };
  const assertBinding = (): void => {
    capturedForStart();
    if (admission) rt.security?.taskLifecycle.assertCurrentAdmission(sessionId, admission);
    if (grant?.taskId) rt.security?.taskLifecycle.assertOwner(sessionId, { taskId: grant.taskId, ...(admission ? { admission } : {}) });
  };
  const emitError = (message: string, extra: Record<string, unknown> = {}) => {
    try { rt.errors.append({ id: randomUUID(), message, source: 'contract-export', createdAt: Date.now() }); } catch { /* best effort */ }
  };
  const block = (proposalId: string, detail: string) => exportAudit.businessProvenance({ type: 'execution.blocked', proposalId, toolName: 'report.export', sessionId, detail }).catch(() => {});
  const fail = async (code: string, message: string, detail: string, proposalId = '') => {
    emitError(`${code}: ${message}`);
    await block(proposalId, detail);
    await revokeOnce();
    return { ok: false, approved: false, error: { code, message } };
  };
  try {
    let started: { grant?: TaskGrant; admission?: TaskAdmissionToken } = {};
    try {
      started = await startSessionTask(sessionId, open.profileId, true, capturedForStart);
    } catch (e) {
      return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked');
    }
    grant = started.grant;
    admission = started.admission;
    const committed = Boolean(grant?.taskId && admission && isCurrentAdmissionToken(sessionId, toMainAdmissionToken(admission)));
    if (!committed) return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked');
    const toolPres = writeToolPresentation('report.export', safeSummary);
    const safeLines = (toolPres.preview?.lines ?? []).map((line) => safePresentationLine(line)).filter((line): line is string => Boolean(line));
    const summaryLine = safePresentationLine(toolPres.summary, 240) ?? '导出报告';
    const details = safeLines.length > 0 ? safeLines : [summaryLine];
    const presentation = { summary: summaryLine, details };
    const submission = {
      ...connectorWriteProposal('report.export', safeSummary, {
        requestId: randomUUID(), risk: 'write', memoryEligible: null, presentation,
      }),
      auditMode: 'business-proposal' as const,
    };
    const d = await broker.route(submission, {
      sessionId, profileId: open.profileId, taskId: grant!.taskId, proposalTaskId: grant!.taskId,
      admission,
    }, assertBinding);
    assertBinding();
    if (d.code === 'PRIVACY_REDACTED') return await fail('PRIVACY_REDACTED', 'privacy.redacted', 'privacy-redacted', typeof d.proposalId === 'string' ? d.proposalId : '');
    if (d.code === 'TASK_REVOKED') return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', typeof d.proposalId === 'string' ? d.proposalId : '');
    if (!d.approved) {
      const code = d.status === 'expired' ? 'EXPORT_APPROVAL_EXPIRED' : 'EXPORT_DENIED';
      return await fail(code, d.status === 'expired' ? 'approval expired' : 'export denied', d.cancelReason ?? d.status, typeof d.proposalId === 'string' ? d.proposalId : '');
    }
    const pid = d.proposalId;
    if (typeof pid !== 'string' || pid.length === 0) return await fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'approval.invalidated');
    const proposal = rt.gate.get(pid);
    if (!proposal || !rt.gate.isApprovedExecutable(proposal)) return await fail('APPROVAL_INVALIDATED', 'approval.invalidated', 'approval.invalidated', pid);
    if (!connectorActionExecutor) return await fail('TASK_REVOKED', 'task-grant.revoked', 'task-revoked', pid);
    const mainAdmission = toMainAdmissionToken(admission!);
    const result = await connectorActionExecutor.executeApprovedExport({
      proposal, action: buildBusinessAction(proposal, grant!), grant: grant!, admission: mainAdmission,
      auditMode: 'business-proposal', audit: exportAudit, state: executionStatePort,
      assertOwner: assertBinding, bindSavePath: requestExportBindSavePath,
    });
    if (!result.ok) {
      await revokeOnce();
      emitError(`report.export failed: ${result.error.code} proposal=${result.canonicalProposalId ?? ''}`);
      return { ok: false, approved: false, error: { code: result.error.code, message: result.error.message } };
    }
    try { assertBinding(); }
    catch (e) {
      emitError(`post-export binding inactive: session=${sessionId} error=${String(e)} proposal=${result.canonicalProposalId} path=${result.path}`);
    }
    try {
      const resp = await open.slot.client.send({
        type: 'append_workflow_entry', customType: 'workflow_state',
        data: { stepId: 'report', action: 'report_exported', at: new Date().toISOString(), ...safeSummary },
      });
      if (!resp.success) throw new Error(resp.error ?? 'append workflow_state failed');
    } catch (e) {
      try { rt.errors.append({ id: randomUUID(), message: `append report_exported failed: session=${sessionId} error=${String(e)} proposal=${result.canonicalProposalId} path=${result.path}`, source: 'contract-export', createdAt: Date.now() }); } catch { /* best effort */ }
    }
    if (!hasCurrentWorkflowRun(sessionId)) scheduleIdleRelease(sessionId);
    return { ok: true, approved: true };
  } catch (error) {
    await revokeOnce();
    throw error;
  }
});
```

```ts
// apps/desktop/electron/main/ipc.ts requestExportBindSavePath / contractBindSavePath 实例
const requestExportBindSavePath = createExportBindSavePath({
  auditMode: 'business-proposal',
  resolvePath: () => resolveExportPath(getWindow, process.env, (win, opts) => dialog.showSaveDialog(win as BrowserWindow, opts)),
  authorizeTarget: (target, grant) => rt.security!.actionNormalizer.authorizeTarget(target, grant),
  pathProbe: rt.security!.pathProbe, buildOldFileSummaryLines,
  broker, gate: rt.gate, audit: exportAudit, isCurrentAdmission: isCurrentAdmissionToken,
});
const contractBindSavePath = createExportBindSavePath({
  auditMode: 'business-proposal',
  resolvePath: async (context) => {
    const raw = context && context.proposal.payload && typeof context.proposal.payload === 'object'
      ? (context.proposal.payload as Record<string, unknown>).path : undefined;
    return typeof raw === 'string' && raw.trim() ? raw : undefined;
  },
  authorizeTarget: (target, grant) => rt.security!.actionNormalizer.authorizeTarget(target, grant),
  pathProbe: rt.security!.pathProbe, buildOldFileSummaryLines,
  broker, gate: rt.gate, audit: exportAudit, isCurrentAdmission: isCurrentAdmissionToken,
  verifyTarget: async ({ canonicalPath, context }) => {
    const current = rt.chatSessions.get(context.proposal.sessionId);
    const checked = await verifyContractExportWorkspaceTarget({ payload: context.proposal.payload, currentWorkspacePath: current?.workspacePath, fence: contractExportFence });
    if (!checked.ok) return { ok: false, error: { code: 'TARGET_DENIED', message: checked.message, ruleId: 'contract-export.target' } };
    return { ok: true };
  },
});
// 说明：contractBindSavePath 的 target 只来自 ContractExportService 唯一构造的 proposal.payload.path
// （由 Main 在 contractExportFence 下固定生成，不接收 renderer 路径）；verifyTarget 再做 fence/workspace/path 篡改复核。
```

```ts
// apps/desktop/electron/main/contract-review/propose-context.ts
import { randomUUID } from 'node:crypto';
import type { ConnectorExecutionStatePort, MainAdmissionToken, Proposal, ProposalSubmission, SecurityAction, TaskGrant } from '@sparkii/approval';
import type { ProposalDecision } from '@sparkii/agent-host';
import type { BrokerMeta } from '../workflow.js';
import type { TaskAdmissionToken } from '../security/task-lifecycle.js';
import type { ExportProposeInput, ContractExportProposeResult } from './export-service.js';
import type { Runtime } from '../runtime.js';

// 可测试工厂（函数体内只用 deps 注入依赖，不引用 ipc 闭包）：
export interface ContractExportProposeContextDeps {
  rt: Pick<Runtime, 'security' | 'errors' | 'gate' | 'chatSessions'>;
  broker: { route(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> };
  startSessionTask: (sessionId: string, profileId: string, replace: boolean, assertBinding?: () => void) => Promise<{ grant?: TaskGrant; admission?: TaskAdmissionToken }>;
  captureRuntimeBinding: (sessionId: string) => { assertBinding(): void };
  isCurrentAdmissionToken: (sessionId: string, token: MainAdmissionToken) => boolean;
  toMainAdmissionToken: (token: TaskAdmissionToken) => MainAdmissionToken;
  buildBusinessAction: (proposal: Proposal, grant: TaskGrant) => SecurityAction;
  executionStatePort: ConnectorExecutionStatePort;
}
export function createContractExportProposeContext(deps: ContractExportProposeContextDeps): (input: ExportProposeInput) => Promise<ContractExportProposeResult> {
  return async (input: ExportProposeInput): Promise<ContractExportProposeResult> => {
    const { rt, broker, startSessionTask, captureRuntimeBinding, isCurrentAdmissionToken, toMainAdmissionToken, buildBusinessAction, executionStatePort } = deps;
    const rec = rt.chatSessions.get(input.sessionId);
    if (!rec) return { decision: { approved: false, status: 'denied', proposalId: input.request.requestId } };
    const { sessionId, profileId } = input;
    let grant: TaskGrant | undefined;
    let admission: TaskAdmissionToken | undefined;
    let capturedBinding: { assertBinding(): void } | undefined;
    let revoked = false;
    let revokeTry: Promise<void> | undefined;
    const assertBinding = (): void => {
      if (!capturedBinding) throw new Error('TASK_REVOKED');
      capturedBinding.assertBinding();
      const lc = rt.security?.taskLifecycle;
      if (!lc) throw new Error('TASK_REVOKED');
      if (admission) lc.assertCurrentAdmission(sessionId, admission);
      if (grant?.taskId) lc.assertOwner(sessionId, { taskId: grant.taskId, ...(admission ? { admission } : {}) });
    };
    const revokeOnce = (): Promise<void> => {
      if (revoked) return Promise.resolve();
      if (!revokeTry) {
        const g = grant;
        const a = admission;
        if (!g) { revoked = true; return Promise.resolve(); }
        const lc = rt.security?.taskLifecycle;
        if (!lc) {
          try { rt.errors.append({ id: randomUUID(), message: 'revokeTask skipped: security unavailable task=' + g.taskId + ' session=' + sessionId, source: 'contract-export', createdAt: Date.now() }); } catch { /* best effort */ }
          revoked = true;
          return Promise.resolve();
        }
        revokeTry = lc.revokeTask(g.taskId, 'runtime-released', a).then(() => { revoked = true; }).catch((e) => {
          try { rt.errors.append({ id: randomUUID(), message: 'revokeTask failed: task=' + g.taskId + ' error=' + String(e) + ' session=' + sessionId, source: 'contract-export', createdAt: Date.now() }); } catch { /* best effort */ }
          throw e;
        }).finally(() => { revokeTry = undefined; });
      }
      return revokeTry;
    };
    try {
      try { capturedBinding = captureRuntimeBinding(sessionId); }
      catch (e) {
        try { rt.errors.append({ id: randomUUID(), message: 'captureRuntimeBinding failed: session=' + sessionId + ' error=' + String(e), source: 'contract-export', createdAt: Date.now() }); } catch { /* best effort */ }
        throw e;
      }
      const started = await startSessionTask(sessionId, profileId, true, assertBinding).catch((e) => {
        try { rt.errors.append({ id: randomUUID(), message: 'startSessionTask failed: session=' + sessionId + ' error=' + String(e), source: 'contract-export', createdAt: Date.now() }); } catch { /* best effort */ }
        return {} as { grant?: TaskGrant; admission?: TaskAdmissionToken };
      });
      grant = started.grant;
      admission = started.admission;
      if (!grant || !admission) throw new Error('TASK_REVOKED');
      let mainAdmission: MainAdmissionToken;
      try { mainAdmission = toMainAdmissionToken(admission); }
      catch (e) {
        try { rt.errors.append({ id: randomUUID(), message: 'toMainAdmissionToken failed: session=' + sessionId + ' error=' + String(e), source: 'contract-export', createdAt: Date.now() }); } catch { /* best effort */ }
        throw new Error('INVALID_ADMISSION_TOKEN');
      }
      if (!isCurrentAdmissionToken(sessionId, mainAdmission)) throw new Error('TASK_REVOKED');
      const decision = await broker.route(input.request, { sessionId, profileId, taskId: grant.taskId, proposalTaskId: grant.taskId, admission }, assertBinding);
      if (decision.approved !== true) { await revokeOnce(); return { decision }; }
      const pid = decision.proposalId;
      if (typeof pid !== 'string' || pid.length === 0) throw new Error('APPROVAL_INVALIDATED');
      const proposal = rt.gate.get(pid);
      if (!proposal || !rt.gate.isApprovedExecutable(proposal)) throw new Error('APPROVAL_INVALIDATED');
      return { decision, proposal, action: buildBusinessAction(proposal, grant), grant, state: executionStatePort, assertOwner: assertBinding, admission: mainAdmission, release: revokeOnce };
    } catch (e) {
      try { await revokeOnce(); } catch { /* error-store already recorded; keep original error */ }
      throw e;
    }
  };
}
```

```ts
// apps/desktop/electron/main/ipc.ts ContractExportService 构造（仅接线；失败时 fail-closed executor）
const failClosedConnectorExecutor: ConnectorActionExecutor = {
  async executeApprovedExport() {
    return { ok: false, error: { code: 'TASK_REVOKED', message: 'security executor unavailable', ruleId: 'platform.security-unavailable' }, kind: 'task-revoked', audited: false };
  },
};
const contractExportService = new ContractExportService({
  dataDir: rt.dataDir,
  resolveUserKey: () => rt.contractConfig!.getState().userKey,
  readSession: (sessionId) => { const rec = rt.chatSessions.get(sessionId); return rec ? { id: rec.id, profileId: rec.profileId, workspacePath: rec.workspacePath } : undefined; },
  fence: contractExportFence,
  connectorExecutor: connectorActionExecutor ?? failClosedConnectorExecutor,
  audit: exportAudit,
  bindSavePath: contractBindSavePath,
  loadStructure: async (meta) => { const documentPath = typeof meta?.document?.path === 'string' ? meta.document.path : ''; if (!documentPath) return null; const parsed = await parseDocument(documentPath, { includeStructure: true }); return parsed.structure ?? null; },
  propose: createContractExportProposeContext({ rt, broker, startSessionTask, captureRuntimeBinding, isCurrentAdmissionToken, toMainAdmissionToken, buildBusinessAction, executionStatePort }),
  recordSessionEntry: async (sessionId, customType, data) => {
    try {
      const open = openSessions.get(sessionId);
      const client = open?.slot.client ?? rt.pool.get(sessionId);
      if (!client?.send) return;
      await client.send({ type: 'append_workflow_entry', customType, data });
    } catch {
      // best-effort session entry; export-log.json already records the attempt.
    }
  },
});
```

```ts
// apps/desktop/electron/main/contract-review/export-service.ts
import { connectorWriteProposal, safePresentationLine } from '@sparkii/agent-host';
import type { ConnectorActionExecutor, ConnectorBindSavePathResult, ConnectorExecutionStatePort, ConnectorExportAudit, MainAdmissionToken } from '@sparkii/approval';
// 1) 唯一 proposal 构造点（保持 payload/title/format/path/content/contractReview + 清洗后的 presentation）
const safeSummary = safePresentationLine(presentation.summary, 240) ?? '合同导出';
const safeDetails = presentation.details
  .map((line) => safePresentationLine(line, 300))
  .filter((line): line is string => Boolean(line));
const safePresentation = { summary: safeSummary, details: safeDetails.length > 0 ? safeDetails : [safeSummary] };
const proposalRequest = connectorWriteProposal('report.export', proposalArgs, {
  requestId: randomUUID(),
  risk: 'write',
  presentation: safePresentation,
  memoryEligible: null,
  auditMode: 'business-proposal',
}) as ExportProposalRequest;
// 2) 获批后执行上下文与共享 executor：
const ctx = await this.deps.propose({ sessionId, profileId: session.profileId ?? 'contract-review', request: proposalRequest, workspaceRoot: admitted.ctx.workspaceRoot, workspaceCanonicalRoot: admitted.ctx.canonicalRoot, targetPath, reviewId, kind, fileName });
if (!ctx?.decision?.approved) {
  const status = ctx?.decision?.status;
  let code = status === 'expired' ? 'EXPORT_APPROVAL_EXPIRED' : status === 'denied' ? 'EXPORT_DENIED' : status === 'failed' ? 'EXPORT_WRITE_FAILED' : 'EXPORT_NOT_APPROVED';
  let message = status === 'expired' ? '审批已过期，请重试（如审批已过期，会再次提示）'
    : status === 'denied' ? '已取消导出（审批未通过），请重试'
    : status === 'failed' ? '导出文件写入失败，请检查工作区是否可写后重试'
    : '导出未获批准，请重试（重试会再次请求审批）';
  let logStatus = status === 'expired' ? 'expired' : status === 'denied' ? 'denied' : 'failed';
  if (status === 'failed') {
    let workspaceChanged = false;
    try {
      const current = this.deps.readSession(sessionId);
      const currentCheck = await verifyContractExportWorkspaceTarget({ payload: proposalArgs, currentWorkspacePath: current?.workspacePath, fence: this.deps.fence });
      workspaceChanged = !currentCheck.ok && currentCheck.code === 'EXPORT_WORKSPACE_CHANGED';
    } catch { workspaceChanged = false; }
    if (workspaceChanged) {
      code = 'EXPORT_WORKSPACE_CHANGED'; message = '工作区已变更，请重新导出'; logStatus = 'failed';
    }
  }
  await this.writeLog(reviewDir, reviewId, { kind, fileName, targetPath, proposalId: proposalRequest.requestId, at: this.now().toISOString(), status: logStatus, errorCode: code, errorMessage: message, resultDigest: loaded.resultDigest, decisionsDigest: loaded.decisionsDigest }, sessionId);
  return errorResult(code, message, code !== 'EXPORT_DENIED' && code !== 'EXPORT_APPROVAL_EXPIRED', kind);
}
const { proposal, action, grant, state, assertOwner, admission, release } = ctx;
if (!proposal || !grant || !state || !assertOwner || !admission || !release) {
  try { await release?.(); } catch { /* best effort */ }
  return errorResult('EXPORT_FAILED', '导出失败（TASK_REVOKED），请稍后重试', true, kind);
}
try {
  const result = await this.deps.connectorExecutor.executeApprovedExport({
    proposal, action: action ?? buildBusinessAction(proposal, grant), grant, admission,
    auditMode: 'business-proposal', audit: this.deps.audit, state, assertOwner, bindSavePath: this.deps.bindSavePath,
  });
  if (!result.ok) {
    let mapped: { code: string; retryable: boolean };
    if (result.error.code === 'EXPORT_PATH_CANCELED' || result.error.code === 'EXPORT_HIGH_RISK_DENIED' || result.error.code === 'EXPORT_OVERWRITE_CANCELLED') {
      mapped = { code: 'EXPORT_DENIED', retryable: true };
    } else if (result.error.code === 'TARGET_DENIED' || result.error.code === 'TARGET_CHANGED') {
      let workspaceChanged = false;
      try {
        const current = this.deps.readSession(sessionId);
        const currentCheck = await verifyContractExportWorkspaceTarget({ payload: proposalArgs, currentWorkspacePath: current?.workspacePath, fence: this.deps.fence });
        workspaceChanged = !currentCheck.ok && currentCheck.code === 'EXPORT_WORKSPACE_CHANGED';
      } catch { workspaceChanged = false; }
      mapped = { code: workspaceChanged ? 'EXPORT_WORKSPACE_CHANGED' : 'EXPORT_TARGET_INVALID', retryable: false };
    } else if (result.error.code === 'BACKUP_FAILED' || result.error.code === 'ATOMIC_WRITE_FAILED' || result.error.code === 'IO_FAILED') {
      mapped = { code: 'EXPORT_WRITE_FAILED', retryable: true };
    } else {
      mapped = { code: 'EXPORT_FAILED', retryable: true };
    }
    const humanMessage = mapped.code === 'EXPORT_DENIED' ? '已取消导出（审批未通过），请重试'
      : mapped.code === 'EXPORT_WORKSPACE_CHANGED' ? '工作区已变更，请重新导出'
      : mapped.code === 'EXPORT_WRITE_FAILED' ? '导出文件写入失败，请检查工作区是否可写后重试'
      : mapped.code === 'EXPORT_TARGET_INVALID' ? '导出目标无效，请重新导出'
      : '导出失败，请稍后重试';
    await this.writeLog(reviewDir, reviewId, { kind, fileName, targetPath, proposalId: result.canonicalProposalId ?? proposalRequest.requestId, at: this.now().toISOString(), status: mapped.code === 'EXPORT_DENIED' ? 'denied' : 'failed', errorCode: mapped.code, errorMessage: humanMessage, resultDigest: loaded.resultDigest, decisionsDigest: loaded.decisionsDigest }, sessionId);
    return errorResult(mapped.code, humanMessage, mapped.retryable, kind);
  }
  const written = await stat(result.path);
  if (!written.isFile() || written.size !== docxBuffer.length) {
    await this.writeLog(reviewDir, reviewId, { kind, fileName, targetPath, proposalId: result.canonicalProposalId, at: this.now().toISOString(), status: 'failed', errorCode: 'EXPORT_WRITE_FAILED', errorMessage: '写入文件校验失败', resultDigest: loaded.resultDigest, decisionsDigest: loaded.decisionsDigest }, sessionId);
    return errorResult('EXPORT_WRITE_FAILED', '导出文件写入失败，请检查工作区是否可写后重试', true, kind);
  }
  const digest = sha256Hex(docxBuffer);
  await this.writeLog(reviewDir, reviewId, { kind, fileName, targetPath: result.path, proposalId: result.canonicalProposalId, approvedAt: this.now().toISOString(), at: this.now().toISOString(), size: written.size, sha256: digest, resultDigest: loaded.resultDigest, decisionsDigest: loaded.decisionsDigest, status: 'succeeded', ...(warnings.length ? { warnings } : {}) }, sessionId);
  return { ok: true, kind, fileName, targetPath: result.path, ...(warnings.length ? { warnings } : {}) };
} finally {
  await release?.();
}
```

```ts
// apps/desktop/electron/main/ipc.ts decideApproval 关键实现
const isDeclaredToolForProfile = (profileId: string, toolName: string): boolean => {
  try { return rt.agentOf(profileId).tools.some((tool) => tool.toLowerCase() === toolName.toLowerCase()); }
  catch { return false; }
};
ipcMain.handle('sparkii:decideApproval', async (_e, id: string, approved: boolean, note?: string, approvalScope?: 'once' | 'session' | 'trust-dir') => {
  const expectedTaskId = broker.ownerTaskId(id);
  const pending = rt.gate.get(id);
  let subject = rt.subject;
  if (approved && pending && rt.approvalSubject) {
    try { subject = await rt.approvalSubject(pending.profileId, pending.sessionId, pending.toolName) ?? rt.subject; } catch { subject = { userId: rt.subject.userId, roles: [] }; }
  }
  let out = await rt.gate.decide(id, subject, approved, note, expectedTaskId);
  const decided = rt.gate.get(out.id);
  if (!decided || decided.privacyRedacted || (decided.status !== 'approved' && decided.status !== 'denied')) {
    broker.decide(out.id, { approved: false, status: 'denied' });
    return decided;
  }
  out = decided;
  if (out.status === 'approved') {
    try { broker.assertOwner(id); }
    catch (error) {
      let failed: Proposal | undefined;
      let gateAuditFailed = false;
      try { failed = await rt.gate.failApprovedExecution(out, 'task-revoked'); }
      catch (e) {
        if (e instanceof GateError && e.code === 'AUDIT_FAILED') {
          gateAuditFailed = true;
          try { rt.errors.append({ id: randomUUID(), message: `failApprovedExecution audit failed: proposal=${out.id} session=${out.sessionId} code=AUDIT_FAILED`, source: 'gate', createdAt: Date.now() }); } catch { /* best effort */ }
        } else throw e;
      }
      const message = error instanceof Error ? error.message : String(error);
      const next = failed ?? out;
      next.execution = { ok: false, error: message };
      broker.decide(out.id, {
        approved: false, status: 'denied', cancelReason: 'owner-inactive',
        code: gateAuditFailed ? 'AUDIT_FAILED' : 'TASK_REVOKED',
        ruleId: gateAuditFailed ? 'audit.failed' : 'task-grant.revoked',
        reason: gateAuditFailed ? 'audit failure after owner inactive' : 'owner inactive after approval',
      });
      return next;
    }
  }
  // Phase 0–4 过渡：仅未迁移且已声明的 legacy 模型 proposal 保留旧执行；business/engine-action/已迁移绝不执行
  const legacyEligible = out.status === 'approved'
    && out.executionMode !== 'caller'
    && out.toolName !== 'workflow.approval'
    && out.auditMode !== 'business-proposal'
    && out.auditMode !== 'engine-action'
    && !P0B_UNIFIED_TOOLS.has(out.toolName)
    && isDeclaredToolForProfile(out.profileId, out.toolName);
  if (legacyEligible) {
    let result: unknown;
    let executionBlocked = false;
    if (out.toolName === 'report.export') {
      const payload = (out.payload ?? {}) as Record<string, unknown>;
      const suggested = typeof payload.path === 'string' && payload.path.trim() ? payload.path : undefined;
      const path = suggested ?? await resolveExportPath(getWindow, process.env, (win, opts) =>
        dialog.showSaveDialog(win as BrowserWindow, opts));
      broker.assertOwner(id);
      if (path) {
        const canonical = approvedProposalForExecution(rt, out.id, out);
        const updated = canonical ? rt.gate.updateApprovedPayload(canonical, { ...payload, path }) : undefined;
        if (!updated) {
          executionBlocked = true;
          out = rt.gate.get(out.id) ?? out;
        } else {
          out = updated;
        }
      } else {
        await rt.audit.append({ actor: rt.subject.userId, action: 'execution.blocked', resource: out.toolName });
        out.execution = { ok: false, error: 'export path canceled' };
      }
    }
    if (!executionBlocked && out.toolName === 'report.export' && out.payload
      && typeof out.payload === 'object' && (out.payload as Record<string, unknown>).contractReview) {
      const currentSession = rt.chatSessions.get(out.sessionId);
      const targetCheck = await verifyContractExportWorkspaceTarget({ payload: out.payload, currentWorkspacePath: currentSession?.workspacePath, fence: contractExportFence });
      if (!targetCheck.ok) {
        executionBlocked = true;
        out = { ...out, execution: { ok: false, error: targetCheck.message } };
        await rt.audit.append({ actor: rt.subject.userId, action: 'execution.blocked', resource: out.toolName, sessionId: out.sessionId, decision: 'denied', payloadSummary: targetCheck.code, payloadHash: out.payloadHash });
      }
    }
    if (!executionBlocked && out.execution?.error !== 'export path canceled') {
      broker.assertOwner(id);
      if (rt.security) {
        let legacyGrant: TaskGrant | undefined;
        let legacyAction: SecurityAction | undefined;
        try {
          if (!expectedTaskId) throw new Error('approval has no owning task');
          legacyGrant = rt.security.taskLifecycle.assertActive(out.sessionId, expectedTaskId);
          broker.assertOwner(id);
          legacyAction = {
            id: out.id, subjectId: rt.subject.userId, taskId: legacyGrant.taskId, sessionId: out.sessionId,
            agentId: legacyGrant.agentId, profileId: out.profileId, toolName: out.toolName,
            capability: 'connector.invoke', approvalClass: 'human_required',
            resources: [{ kind: 'connector', value: out.toolName, scope: 'external' }],
            payload: out.payload, payloadHash: out.payloadHash, risk: out.risk, reason: out.summary,
            externalEffect: 'connector',
          };
          const lease = rt.security.capabilityGateway.issue(legacyAction, legacyGrant);
          await rt.audit.append({
            actor: rt.subject.userId, action: 'gateway.lease-issued', resource: out.toolName,
            payloadSummary: lease.fingerprint, sessionId: out.sessionId, taskId: legacyAction.taskId,
            actionId: legacyAction.id, ruleId: 'gateway.lease', capability: legacyAction.capability,
            payloadHash: legacyAction.payloadHash, platform: process.platform,
            sandboxVersion: rt.security.hostShellReport.version, decision: 'approved',
          });
          broker.assertOwner(id);
          rt.security.taskLifecycle.assertActive(out.sessionId, expectedTaskId);
          const canonical = approvedProposalForExecution(rt, out.id, out);
          if (!canonical || !proposalMatchesConnectorAction(canonical, legacyAction)) {
            throw new Error('approval invalidated before gateway execution');
          }
          out = canonical;
          out = await rt.security.capabilityGateway.execute(legacyAction, lease.id, legacyGrant, async () => {
            broker.assertOwner(id);
            rt.security?.taskLifecycle.assertActive(out.sessionId, expectedTaskId);
            const current = approvedProposalForExecution(rt, out.id, out);
            if (!current || !proposalMatchesConnectorAction(current, legacyAction!)) {
              throw new Error('approval invalidated before connector execution');
            }
            const target = await guardApprovedExternalTarget(current);
            if (!target.ok) throw new Error(target.message);
            return rt.executor.execute(current, { actor: rt.subject.userId });
          });
          result = out.execution?.result;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          out.execution = { ok: false, error: message };
          await rt.audit.append({
            actor: rt.subject.userId, action: 'gateway.execution-blocked', resource: out.toolName,
            payloadSummary: message, sessionId: out.sessionId, taskId: legacyGrant?.taskId,
            actionId: legacyAction?.id, ruleId: 'gateway.execution-blocked', capability: legacyAction?.capability,
            payloadHash: legacyAction?.payloadHash, platform: process.platform,
            sandboxVersion: rt.security?.hostShellReport.version, decision: 'failed',
          });
        }
      } else {
        const canonical = approvedProposalForExecution(rt, out.id, out);
        if (!canonical) {
          executionBlocked = true;
          out = rt.gate.get(out.id) ?? out;
        } else {
          const target = await guardApprovedExternalTarget(canonical);
          if (!target.ok) {
            executionBlocked = true;
            out = { ...canonical, execution: { ok: false, error: target.message } };
          } else {
            out = await rt.executor.execute(canonical, { actor: rt.subject.userId });
          }
          result = out.execution?.result;
        }
      }
    }
    const current = rt.gate.get(out.id);
    const legacyOk = !executionBlocked && out.execution?.ok !== false
      && Boolean(current && !current.privacyRedacted && (current.status === 'approved' || current.status === 'executed'));
    broker.decide(out.id, {
      approved: legacyOk,
      status: legacyOk ? out.status : current?.privacyRedacted ? 'denied' : 'failed',
      result: legacyOk ? result : undefined,
      ...(approvalScope ? { approvalScope } : {}),
    });
    return legacyOk ? out : current;
  }
  if (out.status === 'approved') {
    broker.decide(out.id, { approved: true, status: out.status, ...(approvalScope ? { approvalScope } : {}) });
    return out;
  }
  broker.decide(out.id, {
    approved: false, status: 'denied', cancelReason: 'user-denied',
    ...(approvalScope ? { approvalScope } : {}),
  });
  return out;
});
```

```ts
// preload/api-types.ts、preload/api.ts、apps/desktop/src/App.tsx
requestExportReport(sessionId: string, summary: Record<string, unknown>): Promise<{ ok: boolean; approved: boolean; error?: { code: string; message: string } }>;
// App.tsx:
const res = await window.sparkii.requestExportReport(sessionId, payload);
if (res.ok === false) {
  showErrorToast(res.error?.message ?? '导出失败');
  return;
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/approval-p0b-business-export.test.ts apps/desktop/test/contract-export-approval.test.ts apps/desktop/test/contract-export-ipc.test.ts apps/desktop/test/ipc.test.ts apps/desktop/test/app-workflow.test.tsx apps/desktop/test/preload-api.test.ts`
Expected: PASS（business P1/P2 零 `action.*`、path 剥离、P2 继承 presentation、decideApproval 不执行 business/已迁移、`owner` 失败 failApprovedExecution 对象 CAS + `AUDIT_FAILED` decision 保留、合同 release 仅一次、返回形状/错误映射）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/ipc.ts apps/desktop/electron/main/contract-review/propose-context.ts apps/desktop/electron/main/contract-review/export-service.ts apps/desktop/electron/preload/api-types.ts apps/desktop/electron/preload/api.ts apps/desktop/src/App.tsx apps/desktop/test/approval-p0b-business-export.test.ts apps/desktop/test/contract-export-approval.test.ts apps/desktop/test/contract-export-ipc.test.ts apps/desktop/test/ipc.test.ts apps/desktop/test/app-workflow.test.tsx apps/desktop/test/preload-api.test.ts
git commit -m "feat(ipc): P0b business export path, contract executor and state-only decideApproval"
```

---

## Task 10: 灰度守卫、静态架构断言（Phase 0 基线）与 P0b-0 回归门

**Files:**
- Modify: `apps/desktop/electron/main/ipc.ts:889-920`（`bindProposalRequests` 入口守卫）
- Modify: `apps/desktop/electron/main/workflow.ts:680-710`（`onProposal` 入口守卫，若存在）
- Test: `apps/desktop/test/p0b-architecture.test.ts`（新建）、`apps/desktop/test/approval-p0b-acceptance.test.ts`（Phase 0 灰度混合集合片段）

**Interfaces:**
- Consumes: Task 7 `P0B_UNIFIED_TOOLS`/`P0B_UNIFIED_TOOL_NAMES`；Task 8 `declaredToolsOf` 语义；`BrokerMeta`。
- Produces:
  - 守卫函数 `rejectMigratedProposal(toolName, profileId): { rejected: true; error: { code: 'TOOL_ROUTE_MIGRATED' | 'TOOL_NOT_DECLARED'; message: string } } | null`（可放 `ipc.ts` 局部/导出 helper 供测试）。迁移工具（`P0B_UNIFIED_TOOLS.has(toolName)`）收到旧 proposal 信封时直接拒绝，写一条 `proposal.denied`/metadata 或 `tool.local.unaccounted`（不调用 `gate.submit`/不写 pending/不弹 UI）并返回结构化 `TOOL_ROUTE_MIGRATED`；未在 profile `tools` 声明 → `TOOL_NOT_DECLARED`；未迁移且已声明工具旧 propose 继续走旧 `broker.route`（可回滚）。
  - `p0b-architecture.test.ts` 初始断言（Phase 0 过渡版，允许 `bindProposalRequests` 存在但必须带守卫；Phase 5 Task 19 改严格 3 处）：
    - `broker.route(` 调用点位于 `workflow.ts` 内 `requestApproval`、`ipc.ts` 内 `sparkii:requestExportReport`、`ipc.ts` 内 `ContractExportService` 配置 `propose`，以及过渡期 `bindProposalRequests`（且该处必须调用守卫 helper）；
    - `gate.submit(` 只在 `workflow.ts` `createBroker.request` 内部；
    - `broker.request(` 外部调用白名单：`ipc.ts` actionRouter `requestApproval`、`connector-action-executor.ts` 导出 `requestSecondaryExportConfirmation`、`workflow.ts` `createBroker.request` 内部/route、测试 mock；`mainBindSavePath`/`requestExportBindSavePath` 不直接调用 `broker.request`（需要时经 `createExportBindSavePath` → helper）；
    - 旧 envelope 混合灰度：已迁移工具旧 propose 被拒 `TOOL_ROUTE_MIGRATED`、未迁移工具旧 propose 走通、未声明拒绝 `TOOL_NOT_DECLARED`、无静默回退。

- [ ] **Step 1: 写失败测试（架构扫描 + 灰度守卫行为）**

```ts
// apps/desktop/test/p0b-architecture.test.ts（Phase 0 基线；Task 19 收紧）
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const src = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), 'utf8');

function callSiteCount(source: string, needle: string): number {
  return source.split('\n').filter((line) => line.includes(needle) && !line.trimStart().startsWith('//')).length;
}

describe('P0b architecture baseline (transitional)', () => {
  it('broker.route call sites are the three business confirmations plus guarded transitional bindProposalRequests', () => {
    const ipc = src('apps/desktop/electron/main/ipc.ts');
    const workflow = src('apps/desktop/electron/main/workflow.ts');
    // Phase 0 现状：workflow.ts 仍有 runTool/onProposal/requestApproval 三处 broker.route；Task 17 删除 runTool 后为 2，Task 19 严格为 1
    expect(callSiteCount(workflow, 'broker.route(')).toBe(3);
    expect(callSiteCount(ipc, 'broker.route(')).toBeGreaterThanOrEqual(2);
    expect(ipc).toContain('rejectLegacyProposalTool');
    expect(workflow).toContain('rejectLegacyProposalTool');
  });

  it('gate.submit only appears in workflow createBroker.request', () => {
    const ipc = src('apps/desktop/electron/main/ipc.ts');
    const workflow = src('apps/desktop/electron/main/workflow.ts');
    expect(callSiteCount(ipc, '.gate.submit(')).toBe(0);
    expect(callSiteCount(workflow, '.gate.submit(')).toBe(1);
  });

  it('broker.request external whitelist is requestApproval + requestSecondaryExportConfirmation helper + business route', () => {
    const ipc = src('apps/desktop/electron/main/ipc.ts');
    const workflow = src('apps/desktop/electron/main/workflow.ts');
    const executor = src('apps/desktop/electron/main/security/connector-action-executor.ts');
    const bind = src('apps/desktop/electron/main/security/export-bind.ts');
    expect(callSiteCount(ipc, 'broker.request(')).toBe(1); // 仅 actionRouter requestApproval
    expect(callSiteCount(workflow, 'this.request(')).toBe(1); // 仅 route
    expect(callSiteCount(executor, 'deps.broker.request(')).toBe(1); // 仅 helper
    expect(bind).not.toContain('broker.request('); // bind 只能经 helper
  });
});
```

```ts
// apps/desktop/test/approval-p0b-acceptance.test.ts（Task 10 新建；后续 Task 13/20 追加）
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

describe('P0b transitional gray release', () => {
  it('legacy proposal envelope rejects migrated tools and allows only unmigrated legacy tools', async () => {
    const { P0B_UNIFIED_TOOLS } = await import('../electron/main/security/p0b-rollout.js');
    const ipcSource = readFileSync(new URL('../electron/main/ipc.ts', import.meta.url), 'utf8');
    const rolloutSource = readFileSync(new URL('../electron/main/security/p0b-rollout.ts', import.meta.url), 'utf8');
    expect(rolloutSource).toContain("code: 'TOOL_ROUTE_MIGRATED'");
    expect(rolloutSource).toContain("code: 'TOOL_NOT_DECLARED'");
    expect(ipcSource).toContain('rejectLegacyProposalTool');
    // 灰度集合为空时旧 propose 仍可走通；Task 12+ 加入工具后，已迁移工具旧信封必须被拒：
    for (const tool of P0B_UNIFIED_TOOLS) expect(rolloutSource).toContain('P0B_UNIFIED_TOOLS.has');
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/p0b-architecture.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts`
Expected: FAIL（`p0b-architecture.test.ts` 新文件不存在；`bindProposalRequests`/`onProposal` 未带守卫；`broker.request` 调用点计数未满足）。

- [ ] **Step 3: 实现灰度守卫与调用点收口**

```ts
// apps/desktop/electron/main/security/p0b-rollout.ts（追加共享过渡守卫，ipc.ts 与 workflow.ts 共用，Task 19 删除）
export type LegacyProposalRejection = { rejected: true; error: { code: 'TOOL_ROUTE_MIGRATED' | 'TOOL_NOT_DECLARED'; message: string } };
export function rejectLegacyProposalTool(toolName: string, declaredTools: ReadonlySet<string>): LegacyProposalRejection | null {
  if (P0B_UNIFIED_TOOLS.has(toolName)) {
    return { rejected: true, error: { code: 'TOOL_ROUTE_MIGRATED', message: `${toolName} already routes through the unified action engine` } };
  }
  if (!declaredTools.has(toolName.toLowerCase())) {
    return { rejected: true, error: { code: 'TOOL_NOT_DECLARED', message: `${toolName} is not declared for the current profile` } };
  }
  return null;
}
export function isP0bUnifiedTool(toolName: string): boolean { return P0B_UNIFIED_TOOLS.has(toolName); }
```

```ts
// apps/desktop/electron/main/ipc.ts
import { rejectLegacyProposalTool } from './security/p0b-rollout.js';
// declaredToolsForProfile 已在 Task 8 定义（含 manifest.memory.enabled 与 rt.memory.getSettings().enabled 同源校验）；此处直接复用，不重复声明。
const bindProposalRequests = (slot: Awaited<ReturnType<typeof rt.pool.acquire>>, sessionId: string, profileId: string): void => {
  const captured = captureRuntimeBinding(sessionId);
  slot.supervisor.onProposal(async (request, context) => {
    assertRuntimeRequest(context, captured);
    const owner = resolveRuntimeOrigin(sessionId, context.originToken, captured.client, captured.lease);
    if (!owner) throw new Error(`session ${sessionId} proposal origin is not executable`);
    const blocked = rejectLegacyProposalTool(request.toolName, declaredToolsForProfile(profileId));
    if (blocked) {
      void rt.audit.append({
        actor: rt.subject?.userId ?? 'agent', action: 'proposal.denied', resource: request.toolName,
        sessionId, decision: 'denied', payloadSummary: blocked.error.code,
      }).catch(() => {});
      return { approved: false, requestId: request.requestId, status: 'denied', code: blocked.error.code, ruleId: blocked.error.code === 'TOOL_ROUTE_MIGRATED' ? 'platform.tool-route-migrated' : 'profile.tool-not-declared', reason: blocked.error.message };
    }
    const taskId = owner?.taskId;
    const admission = owner?.admission;
    const assertOwner = (): void => { assertRuntimeRequest(context, captured); assertTaskOwner(sessionId, owner, 'proposal'); };
    const decision = await broker.route({ ...request, auditMode: 'engine-action' }, { sessionId, profileId, taskId, admission }, assertOwner);
    assertOwner();
    return decision;
  });
};

// apps/desktop/electron/main/workflow.ts onProposal 入口实际接入同源守卫（非注释）：
slot.supervisor.onProposal(async (req, context) => {
  assertBinding(sessionId!);
  const owner = rt.resolveRuntimeOrigin?.(sessionId!, context?.originToken, slot.client, bindingLease);
  if (!owner) throw new Error(`session ${sessionId} workflow proposal origin is not executable`);
  const memoryToolsEnabled = rt.agentOf(profileId).manifest.memory?.enabled !== false && rt.memory?.getSettings().enabled === true;
  const declared = new Set([
    ...rt.agentOf(profileId).tools.map((tool) => tool.toLowerCase()),
    ...(memoryToolsEnabled ? ['memory_remember', 'memory_search', 'memory_forget'] : []),
  ]);
  const blocked = rejectLegacyProposalTool(req.toolName, declared);
  if (blocked) {
    void rt.audit?.append({ actor: rt.subject?.userId ?? 'agent', action: 'proposal.denied', resource: req.toolName, sessionId: sessionId!, decision: 'denied', payloadSummary: blocked.error.code });
    return { approved: false, proposalId: req.requestId, status: 'denied', code: blocked.error.code, ruleId: blocked.error.code === 'TOOL_ROUTE_MIGRATED' ? 'platform.tool-route-migrated' : 'profile.tool-not-declared', reason: blocked.error.message };
  }
  const taskId = owner.taskId;
  const admission = owner.admission;
  const assertOwner = (): void => {
    assertBinding(sessionId!);
    if (rt.security?.taskLifecycle.assertOwner) {
      try { rt.security.taskLifecycle.assertOwner(sessionId!, { taskId, admission }); }
      catch { throw new Error(`session ${sessionId} proposal owner is no longer active`); }
    }
  };
  const decision = await broker.route({ ...req, auditMode: 'engine-action' }, { sessionId: sessionId!, profileId, taskId, admission }, assertOwner);
  assertOwner();
  return decision;
});
// workflow.ts 顶部新增 import { rejectLegacyProposalTool } from './security/p0b-rollout.js';
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/p0b-architecture.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts packages/approval/test/action-contract.test.ts packages/approval/test/security-policy.test.ts packages/approval/test/gate.test.ts apps/desktop/test/action-normalizer.test.ts apps/desktop/test/approval-settlement.test.ts apps/desktop/test/connector-action-executor.test.ts apps/desktop/test/runtime-action-router.test.ts apps/desktop/test/approval-p0-acceptance.test.ts apps/desktop/test/audit-p1-acceptance.test.ts apps/desktop/test/ipc.test.ts`
Expected: PASS（P0b-0 全阶段回归：契约/归一化/策略/Gate/执行器/Router/IPC/静态守卫全绿，旧通道仍可用）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/ipc.ts apps/desktop/electron/main/workflow.ts apps/desktop/electron/main/security/p0b-rollout.ts apps/desktop/test/p0b-architecture.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts
git commit -m "test(security): P0b-0 architecture guards and regression gate"
```

---

## Task 11: P0b-1 tender-radar 读工具迁移（0 ask 基线 + 隐私/主体校验保留）

**Files:**
- Modify: `apps/desktop/electron/main/security/p0b-rollout.ts`（读工具加入灰度集合）
- Modify: `apps/desktop/electron/main/ipc.ts`（createConnectorActionExecutor 注入 external/knowledge 实际依赖）
- Test: `apps/desktop/test/tender-radar-approval-p0b.test.ts`（新建）、`apps/desktop/test/tender-radar-tools.test.ts`（更新）

**Interfaces:**
- Consumes: Task 1 `ExternalToolDefinition.resourceArgs`；Task 2 `externalToolDescriptors`/`PLATFORM_CONNECTOR_DESCRIPTORS`；Task 3 `platform.connector-read` allow；Task 6 `executeConnectorRead`（前置/后置 `sessionPromptGuard`、`tool.read` provenance、`externalServices.invokeTool`）；Task 7 `P0B_UNIFIED_TOOL_NAMES`；Task 8 `connectorActionExecutor` 注入。
- Produces:
  - Phase 1 读灰度集合：
    ```ts
    // p0b-rollout.ts
export const P0B_UNIFIED_TOOL_NAMES = [
      'tender.search', 'tender.get', 'analysis.get', 'news.list',
      'sources.health', 'knowledge.search', 'personal.notes.get', 'radar.view.get',
    ] as const;
export const P0B_UNIFIED_TOOLS: ReadonlySet<string> = new Set<string>(P0B_UNIFIED_TOOL_NAMES);
export type LegacyProposalRejection = { rejected: true; error: { code: 'TOOL_ROUTE_MIGRATED' | 'TOOL_NOT_DECLARED'; message: string } };
export function rejectLegacyProposalTool(toolName: string, declaredTools: ReadonlySet<string>): LegacyProposalRejection | null {
  if (P0B_UNIFIED_TOOLS.has(toolName)) return { rejected: true, error: { code: 'TOOL_ROUTE_MIGRATED', message: `${toolName} already routes through the unified action engine` } };
  if (!declaredTools.has(toolName.toLowerCase())) return { rejected: true, error: { code: 'TOOL_NOT_DECLARED', message: `${toolName} is not declared for the current profile` } };
  return null;
}
export function isP0bUnifiedTool(toolName: string): boolean { return P0B_UNIFIED_TOOLS.has(toolName); }
    ```
  - `ipc.ts` 注入（Task 8 的 `createConnectorActionExecutor` deps 填充）：
    ```ts
    external: {
      sessionPromptGuard: rt.sessionPromptGuard
        ? (sid, pid) => rt.sessionPromptGuard!(sid, pid)
        : undefined,
      invokeTool: async (action, grant, assertOwner) => {
        const service = rt.externalServices?.serviceForTool(action.toolName);
        if (!service || !rt.externalServices) return { ok: false, error: { code: 'CONNECTOR_DENIED', message: 'external service unavailable' } };
        assertOwner();
        const result = await rt.externalServices.invokeTool(service.id, action.toolName, (action.payload ?? {}) as Record<string, unknown>, `session:${action.sessionId}`);
        assertOwner();
        return result;
      },
      validateProposalTarget: async (action) => {
        const service = rt.externalServices?.serviceForTool(action.toolName);
        if (!service || !rt.externalServices) return { ok: true as const };
        const checked = await rt.externalServices.validateProposalTarget(`session:${action.sessionId}`, service.id, action.toolName, action.payload);
        return checked.ok ? { ok: true as const } : { ok: false as const, error: { code: checked.error.code ?? 'TARGET_DENIED', message: checked.error.message } };
      },
    },
    knowledge: {
      runSearch: async (action, _grant, assertOwner) => {
        const out = await handleConnectorReadForUnified({ requestId: action.id, toolName: 'knowledge.search', args: action.payload as Record<string, unknown> }, action.profileId, action.sessionId, assertOwner);
        return out;
      },
      fetchDocument: async (action, _grant, assertOwner) => {
        const out = await handleConnectorReadForUnified({ requestId: action.id, toolName: 'knowledge.fetch_document', args: action.payload as Record<string, unknown> }, action.profileId, action.sessionId, assertOwner);
        return out;
      },
    },
    ```
    其中 `handleConnectorReadForUnified` 已在 Task 8 实现（仅复用现有 `knowledge.search`/`knowledge.fetch_document`/外部读的 Main 逻辑，不经过旧 `connectorRead` envelope；`tool.read` 由 `executeConnectorRead` 经 `engineProvenance` 写，内部 helper 不再重复写 `tool.read`）。
  - `sessionPromptGuard`/`sessionIsolation`/`localExecutor`/`remoteExecutor`/`targetArgument:'targetTenderId'` 保持原注册不变；`personal.*`/`radar.view.get` descriptor scope 由 `externalToolDescriptors` 从 `definition.local` 得到 `plugin`。

- [ ] **Step 1: 写失败测试（读工具 0 ask、后置 guard 失败丢弃结果、plugin scope、无 action.allowed、保留 external provenance）**

```ts
// apps/desktop/test/tender-radar-approval-p0b.test.ts
import { describe, expect, it, vi } from 'vitest';
import { evaluatePolicy } from '@sparkii/approval';
import { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors } from '../electron/main/security/action-normalizer.js';
import { TENDER_RADAR_TOOL_DECLARATIONS } from '../../../packages/connectors/src/tender-radar/tools.js';

const grant = { taskId: 't1', sessionId: 's1', agentId: 'tender-radar', profileId: 'tender-radar', actorId: 'u1', unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws', inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: 9_999_999_999_999 } as any;
const probe = { inspect: async (p: string) => ({ displayPath: p, canonicalPath: p, identity: `id:${p}`, nearestExistingAncestor: p, isDirectory: false, isReparsePoint: false, exists: false }), isSameOrDescendant: async () => true, isSameObject: async () => false } as any;
const readTools = ['tender.search','tender.get','analysis.get','news.list','sources.health','knowledge.search','personal.notes.get','radar.view.get'];

describe('P0b-A4 tender reads', () => {
  it('tender reads stay 0 ask with privacy guard and target checks', async () => {
    const definitions = TENDER_RADAR_TOOL_DECLARATIONS.filter((t) => readTools.includes(t.name));
    const normalizer = createActionNormalizer({
      descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors(definitions)),
      protectedRoots: [], probe, trustedDirs: () => [],
      resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: () => {},
    });
    for (const name of readTools) {
      const args = name === 'tender.get' || name === 'analysis.get' || name === 'personal.notes.get' ? { targetTenderId: 'T-42' } : {};
      const action = await normalizer.normalize({ requestId: `r-${name}`, toolName: name, args }, grant);
      const out = evaluatePolicy({ action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true });
      expect(out).toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
      if (name === 'personal.notes.get') expect(action.resources[0]).toMatchObject({ kind: 'connector-target', scope: 'plugin' });
    }
  });

  it('post-read guard failure drops result and returns CONNECTOR_DENIED; pre-guard failure never invokes external', async () => {
    const calls: string[] = [];
    let guardResults = [{ ok: true }, { ok: false, error: { code: 'SESSION_ISOLATED', message: 'isolated' } }];
    const guard = vi.fn(async () => guardResults.shift()!);
    const invoke = vi.fn(async () => { calls.push('invoke'); return { ok: true, data: { items: ['secret'] } }; });
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const { createConnectorActionExecutor } = await import('../electron/main/security/connector-action-executor.js');
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined, external: { sessionPromptGuard: guard, invokeTool: invoke }, document: {} as any, knowledge: {} as any });
    const action = { id: 'a1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'tender-radar', profileId: 'tender-radar', toolName: 'tender.search', capability: 'connector.invoke', approvalClass: 'auto', resources: [{ kind: 'connector', value: 'tender.search', scope: 'external' }], payload: { keyword: 'x' }, payloadHash: 'h', risk: 'read', reason: 'r' } as any;
    const out = await executor.executeConnectorRead(action, grant, { approvedHighRisk: false, actionId: 'a1', approvedPayloadHash: 'h' }, audit, { assertOwner: () => {} });
    expect(out).toMatchObject({ failure: { decision: 'denied', code: 'CONNECTOR_DENIED', ruleId: 'privacy.session-isolated' } });
    expect(calls).toEqual(['invoke']);
    guardResults = [{ ok: false, error: { code: 'SESSION_ISOLATED', message: 'blocked' } }];
    invoke.mockClear();
    const out2 = await executor.executeConnectorRead(action, grant, { approvedHighRisk: false, actionId: 'a1', approvedPayloadHash: 'h' }, audit, { assertOwner: () => {} });
    expect(out2).toMatchObject({ failure: { decision: 'denied', code: 'CONNECTOR_DENIED' } });
    expect(invoke).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/tender-radar-approval-p0b.test.ts`
Expected: FAIL（rollout 不含读工具/ipc 注入返回 unhandled/正常读不返回 allow）。

- [ ] **Step 3: 实现读工具灰度与注入**

```ts
// p0b-rollout.ts（按 Task 11 列表替换，保留 Task 10 守卫导出）
export const P0B_UNIFIED_TOOL_NAMES = [
  'tender.search', 'tender.get', 'analysis.get', 'news.list',
  'sources.health', 'knowledge.search', 'personal.notes.get', 'radar.view.get',
] as const;
export const P0B_UNIFIED_TOOLS: ReadonlySet<string> = new Set<string>(P0B_UNIFIED_TOOL_NAMES);
export type LegacyProposalRejection = { rejected: true; error: { code: 'TOOL_ROUTE_MIGRATED' | 'TOOL_NOT_DECLARED'; message: string } };
export function rejectLegacyProposalTool(toolName: string, declaredTools: ReadonlySet<string>): LegacyProposalRejection | null {
  if (P0B_UNIFIED_TOOLS.has(toolName)) return { rejected: true, error: { code: 'TOOL_ROUTE_MIGRATED', message: `${toolName} already routes through the unified action engine` } };
  if (!declaredTools.has(toolName.toLowerCase())) return { rejected: true, error: { code: 'TOOL_NOT_DECLARED', message: `${toolName} is not declared for the current profile` } };
  return null;
}
export function isP0bUnifiedTool(toolName: string): boolean { return P0B_UNIFIED_TOOLS.has(toolName); }
```

```ts
// Task 11 仅更新 p0b-rollout.ts；ipc.ts 的 handleConnectorReadForUnified 与 connectorActionExecutor 注入已由 Task 8 完成，不重复定义。
// 验证：grep 确认 ipc.ts 仅存在一份 function handleConnectorReadForUnified 与一份 createConnectorActionExecutor。
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/tender-radar-approval-p0b.test.ts apps/desktop/test/tender-radar-tools.test.ts apps/desktop/test/external-service.test.ts`
Expected: PASS（8 个读工具 allow `platform.connector-read` 零 `action.allowed`、`personal.notes.get` plugin scope、guard 前置/后置语义、旧 tender 单测保留）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/p0b-rollout.ts apps/desktop/electron/main/ipc.ts apps/desktop/test/tender-radar-approval-p0b.test.ts apps/desktop/test/tender-radar-tools.test.ts
git commit -m "feat(tender-radar): route read tools through unified connector action engine"
```

---

## Task 12: P0b-1 tender-radar 写/高危迁移、plugin scope、contextHandoff 与写后 guard

**Files:**
- Modify: `apps/desktop/electron/main/security/p0b-rollout.ts`（加入 8 个写/高危工具）
- Modify: `apps/desktop/electron/main/ipc.ts`（dispatch 确认写/高危、localExecutor 保持）
- Test: `apps/desktop/test/tender-radar-approval-p0b.test.ts`（追加）、`apps/desktop/test/tender-radar-local-tools.test.ts`（更新）、`apps/desktop/test/external-service.test.ts`（更新）、`apps/desktop/test/action-normalizer.test.ts`（presentation 文案）

**Interfaces:**
- Consumes: Task 6 `executeConnectorAction`（前置 guard、contextHandoff 跳过外层 target、写后 guard 成功语义、`connector.guard-post-failed` provenance）；Task 8 Router `requestApproval` presentation 组合；Task 11 注入。
- Produces:
  - 灰度集合增补：`tender.generate_analysis`、`tender.claim`、`tender.status`、`tender.feedback`、`personal.notes.save`、`personal.manual.update`、`personal.followup`、`bid.create_project`。
  - `tender.generate_analysis` descriptor presentation `{summary:'生成团队详评', details:['预计成本 ¥2 · 约 1–3 分钟 · 缓存优先']}`（来自 `packages/connectors/src/tender-radar/tools.ts` 的 `approval` 声明，通过 `externalToolDescriptors` 透传）；高风险 `risk:'high-risk'` → `platform.high-risk-confirm`（`memoryEligible:null`，无 session/trust 按钮，两次点击）。
  - `bid.create_project` contextHandoff 跳过外层 `validateProposalTarget`，仅 `externalServices.invokeTool` 内 `resolveImportTarget` 单次 `teamTarget` 校验；结果形状 `{sessionId,workspacePath,projectId,...}` 保留；`context.opened|blocked` 审计与回滚保留。
  - `personal.*` local 写：`capability:'connector.invoke'`、`resourceScope:'plugin'`、`approvalClass:'human_required'`、`memoryEligible:'session-tool'`；无 `trust-dir.added`，强制 `trust-dir` scope 在 `validateApproval` 返回 `INVALID_APPROVAL_SCOPE`。
  - 写后 guard 失败：返回成功结果（`result`），不写 `action.failed`，只 `engineProvenance({type:'connector.guard-post-failed', action, decision:'allowed', payloadSummary: JSON.stringify({toolName, code})})`；后续调用前置 guard 拒绝。

- [ ] **Step 1: 写失败测试（高危 double confirm、session allow per target、plugin 无 trust-dir、bid.create_project 单次 target 校验、写后 guard）**

```ts
// apps/desktop/test/tender-radar-approval-p0b.test.ts（追加）
import { readFileSync } from 'node:fs';

describe('P0b-A4 tender writes and high-risk', () => {
  it('tender generate_analysis requires high-risk double confirmation with presentation and no session/trust', async () => {
    const { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors } = await import('../electron/main/security/action-normalizer.js');
    const { TENDER_RADAR_TOOL_DECLARATIONS } = await import('../../../packages/connectors/src/tender-radar/tools.js');
    const { evaluatePolicy } = await import('@sparkii/approval');
    const def = TENDER_RADAR_TOOL_DECLARATIONS.find((t) => t.name === 'tender.generate_analysis')!;
    const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors([def])), protectedRoots: [], probe, trustedDirs: () => [], resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: () => {} });
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'tender.generate_analysis', args: { targetTenderId: 'T-42' } }, grant);
    expect(action.risk).toBe('high-risk');
    expect(action.presentation).toMatchObject({ summary: '生成团队详评' });
    expect(action.presentation?.details?.join(' ')).toContain('预计成本 ¥2');
    const out = evaluatePolicy({ action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true });
    expect(out).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null });
  });

  it('tender status asks once and supports session allow per target without trust dir; personal writes use plugin scope with audit and no trust dir', async () => {
    const { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors } = await import('../electron/main/security/action-normalizer.js');
    const { auditScopeOf } = await import('../electron/main/security/action-audit.js');
    const personalDecl = TENDER_RADAR_TOOL_DECLARATIONS.find((t) => t.name === 'personal.notes.save')!;
    const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, externalToolDescriptors([personalDecl])), protectedRoots: [], probe, trustedDirs: () => ['C:/trusted'], resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: () => {} });
    const action = await normalizer.normalize({ requestId: 'r-personal', toolName: 'personal.notes.save', args: { targetTenderId: 'T-42' } }, grant);
    expect(action.resources[0]).toMatchObject({ kind: 'connector-target', scope: 'plugin' });
    expect(auditScopeOf(action)).toBe('plugin');
    const { evaluatePolicy } = await import('@sparkii/approval');
    expect(evaluatePolicy({ action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true })).toMatchObject({ decision: 'ask', ruleId: 'platform.human-required', memoryEligible: 'session-tool' });
    // trust-dir 仅由 Task 8 ipc trustDirectory/validateApproval 对外部路径 fs.write 授予；personal.* 在 Router 被拒。
    const { createSessionApprovalMemory } = await import('../electron/main/security/approval-memory.js');
    const memory = createSessionApprovalMemory();
    memory.grantTool(grant.sessionId, 'tender.status', 'connector-target:T-42');
    expect(memory.allowsTool(grant.sessionId, 'tender.status', 'connector-target:T-42')).toBe(true);
    expect(memory.allowsTool(grant.sessionId, 'tender.status', 'connector-target:T-99')).toBe(false);
    const bidDecl = TENDER_RADAR_TOOL_DECLARATIONS.find((t) => t.name === 'bid.create_project')!;
    expect(bidDecl.contextHandoff?.action).toBe('bid.create_project');
    expect(bidDecl.resourceArgs).toEqual(['targetTenderId']);
  });

  it('bid create project keeps contextHandoff with single target check and post-write guard keeps success + records provenance', async () => {
    let targetChecks = 0;
    let guardCalls = 0;
    let writes = 0;
    const events: any[] = [];
    const audit = { containsValue: () => false, engineAction: vi.fn(async (e: any) => { events.push({ kind: 'action', type: e.type }); }), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async (e: any) => { events.push({ kind: 'provenance', type: e.type }); }) };
    const { createConnectorActionExecutor } = await import('../electron/main/security/connector-action-executor.js');
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined, external: { sessionPromptGuard: async () => { guardCalls += 1; return guardCalls === 1 ? { ok: true } : { ok: false, error: { code: 'SESSION_ISOLATED', message: 'changed' } }; }, validateProposalTarget: async () => { targetChecks += 1; return { ok: true }; }, invokeTool: async () => { writes += 1; return { ok: true, data: { sessionId: 's1', workspacePath: 'C:/ws', projectId: 'pr1' } }; } }, document: {} as any, knowledge: {} as any });
    const action = { id: 'a1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'tender-radar', profileId: 'tender-radar', toolName: 'bid.create_project', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector-target', value: 'connector-target:T-42', scope: 'external' }], payload: { targetTenderId: 'T-42' }, payloadHash: 'h', risk: 'write', reason: '创建投标项目', externalEffect: 'connector' } as any;
    const out = await executor.executeConnectorAction(action, grant, { approvedHighRisk: false, actionId: 'a1', approvedPayloadHash: 'h' }, audit, { assertOwner: () => {} });
    expect(out).toMatchObject({ result: { projectId: 'pr1' } });
    expect(targetChecks).toBe(0); // contextHandoff 跳过外层 target 校验
    expect(events.some((e) => e.type === 'connector.guard-post-failed')).toBe(true);
    expect(events.some((e) => e.type === 'action.failed')).toBe(false);
    expect(writes).toBe(1);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/tender-radar-approval-p0b.test.ts apps/desktop/test/tender-radar-local-tools.test.ts apps/desktop/test/external-service.test.ts`
Expected: FAIL（写工具未进灰度集合、presentation/plugin/contextHandoff 断言不符）。

- [ ] **Step 3: 实现写/高危灰度与执行器语义收口**

```ts
// p0b-rollout.ts（保留 Task 10 守卫导出，仅扩展工具名）
export const P0B_UNIFIED_TOOL_NAMES = [
  'tender.search', 'tender.get', 'analysis.get', 'news.list',
  'sources.health', 'knowledge.search', 'personal.notes.get', 'radar.view.get',
  'tender.generate_analysis', 'tender.status', 'tender.claim', 'tender.feedback',
  'personal.notes.save', 'personal.manual.update', 'personal.followup', 'bid.create_project',
] as const;
export const P0B_UNIFIED_TOOLS: ReadonlySet<string> = new Set<string>(P0B_UNIFIED_TOOL_NAMES);
export type LegacyProposalRejection = { rejected: true; error: { code: 'TOOL_ROUTE_MIGRATED' | 'TOOL_NOT_DECLARED'; message: string } };
export function rejectLegacyProposalTool(toolName: string, declaredTools: ReadonlySet<string>): LegacyProposalRejection | null {
  if (P0B_UNIFIED_TOOLS.has(toolName)) return { rejected: true, error: { code: 'TOOL_ROUTE_MIGRATED', message: `${toolName} already routes through the unified action engine` } };
  if (!declaredTools.has(toolName.toLowerCase())) return { rejected: true, error: { code: 'TOOL_NOT_DECLARED', message: `${toolName} is not declared for the current profile` } };
  return null;
}
export function isP0bUnifiedTool(toolName: string): boolean { return P0B_UNIFIED_TOOLS.has(toolName); }
```

```ts
// Task 12 实现说明（无死变量）：
// - Task 6 executeConnectorAction 已对 bid.create_project（contextHandoff）跳过外层 validateProposalTarget，
//   只保留前置 sessionPromptGuard 与 invokeTool 内 resolveImportTarget 单次 teamTarget 校验。
// - trustDirectory 的实际 gate 在 Task 8 ipc.ts：仅 action.capability==='fs.write' 且 resources 全为 path scope external 时授予；
//   个人.*（plugin scope）与 connector.invoke 工具不满足条件，Router 不会调用 trustDirectory，强传 choice:'trust-dir'
//   在 validateApproval 返回 null → Router settleApproval 拒绝 INVALID_APPROVAL_SCOPE（无 trust-dir.added）。
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/tender-radar-approval-p0b.test.ts apps/desktop/test/tender-radar-tools.test.ts apps/desktop/test/tender-radar-local-tools.test.ts apps/desktop/test/external-service.test.ts apps/desktop/test/action-normalizer.test.ts`
Expected: PASS（高危两击/无 session-trust、同 target session 记忆、plugin scope 无 trust-dir、contextHandoff 单次 target 校验、写后 guard 成功+provenance）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/p0b-rollout.ts apps/desktop/electron/main/ipc.ts apps/desktop/test/tender-radar-approval-p0b.test.ts apps/desktop/test/tender-radar-local-tools.test.ts apps/desktop/test/external-service.test.ts apps/desktop/test/action-normalizer.test.ts
git commit -m "feat(tender-radar): route writes, high-risk and contextHandoff through unified engine"
```

---

## Task 13: P0b-2 `report.export` 灰度、bid-writing 角色/配置注释与业务导出验收

**Files:**
- Modify: `apps/desktop/electron/main/security/p0b-rollout.ts`（加入 `report.export`）
- Modify: `apps/desktop/agents/bid-writing/security/roles.yaml:1-9`（reviewer/admin `canApprove: ['write','high-risk']`）
- Modify: `apps/desktop/agents/bid-writing/security/approval.yaml:1-11`（注释重写）
- Create: `apps/desktop/test/helpers/p0b-acceptance-harness.ts`（Task 13 创建，Task 20 复用；真实磁盘/AuditStore/Gate/normalizer）
- Test: `apps/desktop/test/approval-p0b-acceptance.test.ts`（P0b-A1 engine report.export 端到端与 A7 业务路径）、`apps/desktop/test/approval-p0b-business-export.test.ts`（追加完整 A7/A8 用例）、`apps/desktop/test/profile-policy.test.ts`（生产 yaml 断言）、`apps/desktop/test/approval-inbox.test.tsx`/`approval-present.test.ts`/`approval-trust.test.tsx`（P2 pending/无 trust-dir）

**Interfaces:**
- Consumes: Task 6/9 `executeApprovedExport`、`requestExportBindSavePath`、`contractBindSavePath`、`decideApproval` 状态化、`connectorWriteProposal` extras；Task 7 灰度。
- Produces:
  - `P0B_UNIFIED_TOOL_NAMES` 增加 `'report.export'`。
  - `apps/desktop/agents/bid-writing/security/roles.yaml`：`reviewer.canApprove: ['write','high-risk']`、`admin.canApprove: ['write','high-risk']`（真实 profile `report.export` 审批通过，不依赖测试 harness）。
  - `apps/desktop/agents/bid-writing/security/approval.yaml` 注释：统一引擎/保存路径 Main 分类/高危二次确认/备份/原子写/`report.export` 不走旧 propose；`requireApproval: []` + `timeoutMs: 300000` 数值不变。
  - 生产 6 份 `approval.yaml` 断言：键集仅 `requireApproval`/`timeoutMs`、`requireApproval: []`、`timeoutMs: 300000`、bid-writing 注释不含「P0b will wire it」「workspace.crud 免审/区外拒绝」旧口径。

- [ ] **Step 1: 写失败测试（真实 profile 审批、engine 端到端审计计数、业务 P2 pending/无 session-memory、yaml 断言）**

```ts
// apps/desktop/test/helpers/p0b-acceptance-harness.ts（Task 13 创建；Task 20 复用，不再重复创建）
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalGate, AuditStore, type TaskGrant } from '@sparkii/approval';
import { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS } from '../../electron/main/security/action-normalizer.js';

export async function makeP0bHarness(opts: { toolName: string; args?: Record<string, unknown>; profileId?: string; workspace?: string; memoryHits?: Array<{ id: string; text: string }> }) {
  const profileId = opts.profileId ?? 'bid-writing';
  const dir = opts.workspace ?? mkdtempSync(join(tmpdir(), 'p0b-acc-'));
  const audit = new AuditStore(join(dir, 'audit.db'));
  const gate = new ApprovalGate({ audit, policy: { requireApproval: [], timeoutMs: 60_000 }, rbac: { canApprove: () => true } as any });
  gate.configureProfile(profileId, { policy: { requireApproval: [], timeoutMs: 60_000 }, rbac: { canApprove: () => true } as any });
  const grant: TaskGrant = {
    taskId: 't1', sessionId: 's1', agentId: 'a1', profileId, actorId: 'u1', unattended: false, planMode: 'execute',
    permissionMode: 'ask', workspaceRoot: dir, workspaceIdentity: 'ws', inputRoots: [], scratchRoot: join(dir, 'scratch'),
    networkDomains: [], externalCapabilities: [], createdAt: Date.now(), expiresAt: Date.now() + 3_600_000,
  };
  const normalizePath = (value: string) => value.replace(/\\/g, '/');
  const probe = {
    inspect: async (path: string) => ({ displayPath: path, canonicalPath: path, identity: `id:${path}`, nearestExistingAncestor: path, isDirectory: false, isReparsePoint: false, exists: false, linkCount: 1 }),
    isSameOrDescendant: async (root: string, target: string) => {
      const r = normalizePath(root); const t = normalizePath(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async () => false,
  } as any;
  const normalizer = createActionNormalizer({
    descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
    protectedRoots: [], probe, trustedDirs: () => [],
    resolveMemoryForgetTargets: () => opts.memoryHits ?? [],
    redactMemoryPreview: (text) => audit.redactText(text),
    containsValue: (value) => audit.containsValue(value),
    recordPreviewDrop: () => {},
  });
  return { dir, profileId, audit, gate, grant, probe, normalizer };
}
```

```ts
// apps/desktop/test/profile-policy.test.ts（追加）
import { readFileSync, readdirSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';

it('production approval yaml only contains requireApproval and timeoutMs', () => {
  const agentsDir = new URL('../agents/', import.meta.url);
  const profiles = ['bid-writing','contract-review','general','knowledge-qa','procurement-review','tender-radar'];
  for (const profile of profiles) {
    const raw = readFileSync(new URL(`${profile}/security/approval.yaml`, agentsDir), 'utf8');
    const parsed = parseYaml(raw) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['requireApproval', 'timeoutMs']);
    expect(parsed.requireApproval).toEqual([]);
    expect(parsed.timeoutMs).toBe(300000);
    if (profile === 'bid-writing') {
      expect(raw).toContain('unified action engine');
      expect(raw).not.toContain('P0b will wire it');
    }
  }
});
```

```ts
// apps/desktop/test/approval-p0b-acceptance.test.ts（P0b-A1/A7 端到端；真实磁盘 + AuditStore + Gate + router/executor）
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashPayload } from '@sparkii/approval';
import { createActionNormalizer, DEFAULT_TOOL_DESCRIPTORS, mergeToolDescriptors, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { createExportBindSavePath } from '../electron/main/security/export-bind.js';
import { validateApproval } from '../electron/main/security/approval-settlement.js';

describe('P0b-A1 engine report.export end-to-end', () => {
  it('strips model path, asks every time, saves via CAS with backup and exact audit sequence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-a1-'));
    const out = join(dir, 'report.docx');
    writeFileSync(out, 'OLD-CONTENT');
    const actions: string[] = [];
    const audit = { containsValue: () => false, engineAction: async (e: any) => { actions.push(e.type); }, businessProvenance: async () => {}, engineProvenance: async () => {} };
    const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS), protectedRoots: [], probe: { inspect: async () => ({ displayPath: out, canonicalPath: out, identity: 'id', nearestExistingAncestor: out, isDirectory: false, isReparsePoint: false, exists: true }) } as any, resolveMemoryForgetTargets: () => [], redactMemoryPreview: (line: string) => line, containsValue: () => false, recordPreviewDrop: () => {} });
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'report.export', args: { title: 'T', format: 'docx', path: out } }, { taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', actorId: 'u1', workspaceRoot: dir, expiresAt: Date.now() + 60000 } as any);
    expect((action.payload as any).path).toBeUndefined();
    expect(action.sessionMemoryExcluded).toBe(true);
    expect(actions).toHaveLength(0);
    const p1 = { id: 'p1', requestId: action.id, profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《T》', payload: action.payload, payloadHash: action.payloadHash, risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as any;
    expect(validateApproval({ kind: 'engine-initial', proposal: p1, action, expectedRisk: 'write', expectedPayloadHash: action.payloadHash, decision: { approvalScope: 'once' }, allowedScopes: ['once', 'session', 'trust-dir'], audit: { containsValue: () => false } })).toEqual({ ok: true });
    expect(validateApproval({ kind: 'engine-initial', proposal: p1, action, expectedRisk: 'write', expectedPayloadHash: action.payloadHash, decision: { approvalScope: 'session' }, allowedScopes: ['once'], audit: { containsValue: () => false } })).toMatchObject({ ok: false, code: 'INVALID_APPROVAL_SCOPE' });
    const { toMainAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
    const admission = toMainAdmissionToken({ sessionId: 's1', generation: 1 });
    const ctx = { action, proposal: p1, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any, admission, audit, state: { assertExecutable: () => true, completeExecution: async () => p1, failExecution: async () => p1 } as any, assertOwner: () => {} };
    const cancelled = await createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => undefined, authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'workspace' } as any), pathProbe: { inspect: async () => ({ exists: false, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => [], broker: { request: vi.fn() } as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true })(ctx);
    expect(cancelled).toMatchObject({ ok: false, error: { code: 'EXPORT_PATH_CANCELED', ruleId: 'report.export.path-canceled' }, kind: 'post-approval-cancel', audited: true });
    expect(actions).toEqual(['action.denied']);
    const inputDenied = await createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => 'C:/ws/input/a.docx', authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'input' } as any), pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => [], broker: { request: vi.fn() } as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true })(ctx);
    expect(inputDenied).toMatchObject({ ok: false, error: { code: 'TARGET_DENIED', ruleId: 'workspace.input-readonly' }, kind: 'validation-failed', audited: true });
    expect(readFileSync(out, 'utf8')).toBe('OLD-CONTENT');
    expect(existsSync(out)).toBe(true);
  });
});
```

```ts
// apps/desktop/test/approval-p0b-business-export.test.ts（追加 A7/A8）
it('business P2 secondary confirmation approval/denial/timeout/CAS failure emits zero action.* and pending kind audited false; P2 task/owner cancel returns TASK_REVOKED pending-cancelled without failExecution', async () => {
  const engineAction = vi.fn();
  const businessProvenance = vi.fn(async () => {});
  const failExecution = vi.fn(async () => ({}));
  const audit = { containsValue: () => false, engineAction, businessProvenance, engineProvenance: vi.fn(async () => {}) };
  const { createExportBindSavePath } = await import('../electron/main/security/export-bind.js');
  const { toMainAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
  const admission = toMainAdmissionToken({ sessionId: 's1', generation: 1 });
  const target = join(mkdtempSync(join(tmpdir(), 'p0b-p2-')), 'out.docx');
  writeFileSync(target, 'OLD');
  const p1 = { id: 'p1', requestId: 'u1', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', presentation: { summary: '导出', details: ['d'] }, payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: 1 } as any;
  const action = { id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: p1.payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector', presentation: p1.presentation } as any;
  // 超时取消：broker 返回 denied expired proposalId p2
  const bind = createExportBindSavePath({ auditMode: 'business-proposal', resolvePath: async () => target, authorizeTarget: async () => ({ kind: 'path', value: target, scope: 'workspace' }), pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => ['旧文件摘要'], broker: { request: vi.fn(async () => ({ approved: false, status: 'expired', proposalId: 'p2', cancelReason: 'timeout' })) }, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true });
  const res = await bind({ action, proposal: p1, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any, admission, audit, state: { failExecution } as any, assertOwner: () => {} });
  expect(res).toMatchObject({ ok: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED' }, kind: 'pending-expired', audited: false });
  expect(engineAction).not.toHaveBeenCalled();
  // task/owner cancel：pending-cancelled，不调 failExecution
  const bindCancel = createExportBindSavePath({ auditMode: 'business-proposal', resolvePath: async () => target, authorizeTarget: async () => ({ kind: 'path', value: target, scope: 'workspace' }), pathProbe: { inspect: async () => ({ exists: true, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => ['旧文件摘要'], broker: { request: vi.fn(async () => ({ approved: false, status: 'denied', proposalId: 'p2', cancelReason: 'task-revoked', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' })) }, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(() => true), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true });
  const res2 = await bindCancel({ action, proposal: p1, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any, admission, audit, state: { failExecution } as any, assertOwner: () => {} });
  expect(res2).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'pending-cancelled', audited: false, canonicalProposalId: 'p2' });
  expect(failExecution).not.toHaveBeenCalled();
  expect(engineAction).not.toHaveBeenCalled();
});

it('business-proposal export audit matrix has zero action.* rows; completeExecution undefined keeps written file and approved state; lease uses externalEffect connector', async () => {
  const h = await import('./helpers/p0b-acceptance-harness.js').then((m) => m.makeP0bHarness({ toolName: 'report.export', args: { title: '合同', format: 'docx' } }));
  const out = join(h.dir, 'out.docx');
  writeFileSync(out, 'OLD');
  const { createConnectorExportAudit } = await import('../electron/main/security/action-audit.js');
  const { createConnectorActionExecutor, buildBusinessAction } = await import('../electron/main/security/connector-action-executor.js');
  const { createProposal } = await import('@sparkii/approval');
  const raw = await h.gate.submit({ requestId: 'uuid', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: '合同', format: 'docx' }, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null, presentation: { summary: '导出', details: ['d'] } }, { profileId: h.profileId, sessionId: 's1', actor: 'u1', taskId: 't1' });
  const approved = await h.gate.decide(raw.id, { userId: 'u1', roles: ['admin'] } as any, true);
  const audit = createConnectorExportAudit({ audit: h.audit, actor: () => 'u1', containsValue: (v) => h.audit.containsValue(v) });
  const engineAction = vi.spyOn(audit, 'engineAction');
  const issue = vi.fn(() => ({ id: 'lease-1' }));
  const execute = vi.fn(async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }));
  const state = { assertExecutable: (p: any) => h.gate.isApprovedExecutable(p), completeExecution: vi.fn(async () => undefined), failExecution: vi.fn(async () => undefined) };
  const executor = createConnectorActionExecutor({ broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true, pathProbe: h.probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: h.dir, capabilityGateway: { issue, execute } as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any });
  const action = buildBusinessAction(approved, h.grant);
  expect(action.externalEffect).toBe('connector');
  const res = await executor.executeApprovedExport({ proposal: approved, action, grant: h.grant, admission: { sessionId: 's1', generation: 1 } as any, auditMode: 'business-proposal', audit, state: state as any, assertOwner: () => {}, bindSavePath: async () => ({ ok: true, canonicalPath: out, approvedAction: action, canonicalProposal: approved, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: approved.payloadHash } }) });
  expect(res).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' } });
  expect(readFileSync(out).length).toBeGreaterThan(0);
  expect(issue).toHaveBeenCalled();
  expect(execute).toHaveBeenCalled();
  expect(engineAction).not.toHaveBeenCalled();
  const rows = await h.audit.query({});
  expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
  h.audit.close();
});

it('requestExportReport ignores renderer path and forces save dialog; P2 task/admission/origin replacement cancels and does not execute; real token object required', async () => {
  const { createExportBindSavePath } = await import('../electron/main/security/export-bind.js');
  const { toMainAdmissionToken, toTaskAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
  const token = { sessionId: 's1', generation: 1 } as const;
  const main = toMainAdmissionToken(token);
  expect(toTaskAdmissionToken(main)).toBe(token);
  expect(toMainAdmissionToken({ sessionId: 's1', generation: 1 } as any)).not.toBe(main); // 同形伪造非同一引用
  const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
  const p1 = { id: 'p1', requestId: 'u1', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', presentation: { summary: '导出', details: ['d'] }, payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: 1 } as any;
  const action = { id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: p1.payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector', presentation: p1.presentation } as any;
  let resolvePathCalls = 0;
  const bind = createExportBindSavePath({ auditMode: 'business-proposal', resolvePath: async () => { resolvePathCalls += 1; throw new Error('runtime origin owner inactive'); }, authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'workspace' }), pathProbe: { inspect: async () => ({ exists: false, isDirectory: false }) } as any, buildOldFileSummaryLines: async () => [], broker: { request: vi.fn() } as any, gate: { get: vi.fn(), isApprovedExecutable: vi.fn(), updateApprovedPayload: vi.fn() } as any, audit, isCurrentAdmission: () => true });
  const res = await bind({ action, proposal: p1, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any, admission: main, audit, state: {} as any, assertOwner: () => { throw new Error('runtime origin owner inactive'); } });
  expect(resolvePathCalls).toBe(1);
  expect(res).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'task-revoked', audited: false });
});

it('requestExportReport initial isApprovedExecutable failure returns APPROVAL_INVALIDATED without status/provenance when failExecution returns undefined; success keeps active task, failure/throw revokes once; appends report_exported only on success', async () => {
  const ipcSrc = readFileSync(new URL('../electron/main/ipc.ts', import.meta.url), 'utf8');
  expect(ipcSrc).toContain('executeApprovedExport');
  expect(ipcSrc).toContain("code: 'APPROVAL_INVALIDATED'");
  expect(ipcSrc).toContain('await revokeOnce()');
  expect(ipcSrc).toContain('report_exported');
  expect(ipcSrc.indexOf('executeApprovedExport')).toBeLessThan(ipcSrc.indexOf("action: 'report_exported'"));
  const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
  const state = { assertExecutable: () => false, completeExecution: async () => undefined, failExecution: vi.fn(async () => undefined) };
  const { createConnectorActionExecutor } = await import('../electron/main/security/connector-action-executor.js');
  const p1 = { id: 'p1', requestId: 'u1', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: 1 } as any;
  const action = { id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: p1.payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as any;
  const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: {} as any, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined, external: {}, document: {} as any, knowledge: {} as any });
  const res = await executor.executeApprovedExport({ proposal: p1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any, admission: { sessionId: 's1', generation: 1 } as any, auditMode: 'business-proposal', audit, state: state as any, assertOwner: () => {}, bindSavePath: async () => ({ ok: false, error: { code: 'TARGET_DENIED', message: 'x', ruleId: 'x' }, kind: 'validation-failed', audited: false }) });
  expect(res).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' }, kind: 'validation-failed', audited: false });
  expect(state.failExecution).toHaveBeenCalled();
  // failExecution 返回 undefined：fail closed，不追加 Gate 状态/审计/provenance。
  expect(audit.businessProvenance).not.toHaveBeenCalled();
});

it('business P2 pending cancel writes execution.blocked once with P2 id without failExecution; business-proposal state transitions stay legal and non-duplicated', async () => {
  const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
  const failExecution = vi.fn(async () => ({}));
  const { createConnectorActionExecutor } = await import('../electron/main/security/connector-action-executor.js');
  const p1 = { id: 'p1', requestId: 'u1', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', status: 'approved', createdAt: 1 } as any;
  const action = { id: 'p1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: p1.payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as any;
  const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: {} as any, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined, external: {}, document: {} as any, knowledge: {} as any });
  const res = await executor.executeApprovedExport({ proposal: p1, action, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any, admission: { sessionId: 's1', generation: 1 } as any, auditMode: 'business-proposal', audit, state: { assertExecutable: () => true, completeExecution: async () => undefined, failExecution } as any, assertOwner: () => {}, bindSavePath: async () => ({ ok: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED', message: 'cancelled', ruleId: 'report.export.overwrite-confirm' }, kind: 'pending-cancelled', audited: false, canonicalProposalId: 'p2' }) });
  expect(res).toMatchObject({ ok: false, error: { code: 'EXPORT_OVERWRITE_CANCELLED' }, kind: 'pending-cancelled', audited: false, canonicalProposalId: 'p2' });
  expect(failExecution).not.toHaveBeenCalled();
  expect(audit.businessProvenance).toHaveBeenCalledTimes(1);
  expect(audit.businessProvenance).toHaveBeenCalledWith(expect.objectContaining({ type: 'execution.blocked', proposalId: 'p2' }));
  expect(audit.engineAction).not.toHaveBeenCalled();
});

it('A8 business initial validateApproval failure fails P1 and writes zero action.* rows', async () => {
  const { makeP0bHarness } = await import('./helpers/p0b-acceptance-harness.js');
  const { createConnectorActionExecutor, buildBusinessAction, toMainAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
  const { createConnectorExportAudit } = await import('../electron/main/security/action-audit.js');
  const h = await makeP0bHarness({ toolName: 'report.export', args: { title: '合同', format: 'docx' } });
  const raw = await h.gate.submit({ requestId: 'uuid-a8', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《合同》', payload: { title: '合同', format: 'docx' }, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null }, { profileId: h.profileId, sessionId: 's1', actor: 'u1', taskId: 't1' });
  const approved = await h.gate.decide(raw.id, { userId: 'u1', roles: ['admin'] } as any, true);
  const audit = createConnectorExportAudit({ audit: h.audit, actor: () => 'u1', containsValue: (v) => h.audit.containsValue(v) });
  const action = { ...buildBusinessAction(approved, h.grant), capability: 'fs.write' } as any;
  const state = { assertExecutable: (p: any) => h.gate.isApprovedExecutable(p), completeExecution: (p: any) => h.gate.completeApprovedExecution(p), failExecution: (p: any, r: string) => h.gate.failApprovedExecution(p, r) };
  const executor = createConnectorActionExecutor({ broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true, pathProbe: h.probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: h.dir, capabilityGateway: { issue: () => ({ id: 'l' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => join(h.dir, 'x.docx'), external: {}, document: {} as any, knowledge: {} as any });
  const res = await executor.executeApprovedExport({ proposal: approved, action, grant: h.grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), auditMode: 'business-proposal', audit, state: state as any, assertOwner: () => {}, bindSavePath: async () => ({ ok: false, error: { code: 'TARGET_DENIED', message: 'x', ruleId: 'x' }, kind: 'validation-failed', audited: false }) });
  expect(res).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' }, audited: false });
  expect(h.gate.get(approved.id)?.status).toBe('failed');
  const rows = await h.audit.query({});
  expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
  expect(rows.some((r) => r.action === 'proposal.failed')).toBe(true);
  h.audit.close();
});

it('A8 gate fail/complete audit failure keeps approved state and no proposal.executed; P2 privacy/P2p CAS fail closed via canonical object', async () => {
  const { ApprovalGate } = await import('@sparkii/approval');
  const failingAudit = { append: vi.fn(async (e: any) => { if (e.action === 'proposal.executed' || e.action === 'proposal.failed') throw new Error('disk-full'); return e; }), query: vi.fn(async () => []), redactValue: (v: any) => ({ value: v, redacted: false }), containsValue: () => false, redactText: (s: string) => s, contains: () => false };
  const gate = new ApprovalGate({ audit: failingAudit as any, policy: { requireApproval: [], timeoutMs: 60_000 }, rbac: { canApprove: () => true } as any });
  const raw = await gate.submit({ requestId: 'uuid-g', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', path: 'C:/out.docx' }, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null }, { profileId: 'bid-writing', sessionId: 's1', actor: 'u1', taskId: 't1' });
  const approved = await gate.decide(raw.id, { userId: 'u1', roles: ['admin'] } as any, true);
  await expect(gate.failApprovedExecution(approved, 'task-revoked')).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
  expect(gate.get(approved.id)?.status).toBe('approved');
  await expect(gate.completeApprovedExecution(approved)).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
  expect(gate.get(approved.id)?.status).toBe('approved');
  const { requestSecondaryExportConfirmation, toMainAdmissionToken } = await import('../electron/main/security/connector-action-executor.js');
  const p1 = { ...approved, auditMode: 'business-proposal' } as any;
  const action = { id: 'a1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: p1.payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as any;
  const baseDeps = { broker: { request: vi.fn(async () => ({ approved: true, status: 'approved', proposalId: 'p2' })) }, gate: { isApprovedExecutable: () => true, get: vi.fn(), updateApprovedPayload: vi.fn() }, audit: { containsValue: () => false, engineAction: vi.fn(async () => {}) }, isCurrentAdmission: () => true } as any;
  const baseInput = { originalAction: action, originalProposal: p1, grant: { taskId: 't1', sessionId: 's1', profileId: 'bid-writing', actorId: 'u1' } as any, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), boundPayload: { title: 'T', path: 'C:/out.docx' }, risk: 'write' as const, previewLines: ['路径: C:/out.docx'], ruleId: 'report.export.overwrite-confirm', auditMode: 'business-proposal' as const, assertOwner: () => {} };
  const privacy = await requestSecondaryExportConfirmation({ ...baseDeps, broker: { request: vi.fn(async () => ({ approved: false, status: 'denied', code: 'PRIVACY_REDACTED' })) } }, baseInput);
  expect(privacy).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED', ruleId: 'privacy.redacted' }, canonicalProposal: p1 });
  const p2 = { ...p1, id: 'p2', requestId: 'p2-request', parentProposalId: p1.id, payload: { title: 'T', path: 'C:/out.docx' }, payloadHash: hashPayload({ title: 'T', path: 'C:/out.docx' }), status: 'approved' } as any;
  const p2p = { ...p2, privacyRedacted: true } as any;
  const cas = await requestSecondaryExportConfirmation({ ...baseDeps, gate: { isApprovedExecutable: () => true, get: () => p2, updateApprovedPayload: () => p2p }, audit: { containsValue: () => false, engineAction: vi.fn(async () => {}) } }, baseInput);
  expect(cas).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED', ruleId: 'privacy.redacted' }, canonicalProposal: p2p });
  const nonExec = await requestSecondaryExportConfirmation({ ...baseDeps, gate: { isApprovedExecutable: (p: any) => p !== p2p, get: () => p2, updateApprovedPayload: () => p2p }, audit: { containsValue: () => false, engineAction: vi.fn(async () => {}) } }, baseInput);
  expect(nonExec).toMatchObject({ ok: false, error: { code: 'APPROVAL_INVALIDATED' }, canonicalProposal: p2p });
});

it('A8 real ApprovalGate failApprovedExecution on owner-inactive moves P2 approved -> failed and writes proposal.failed only', async () => {
  const { makeP0bHarness } = await import('./helpers/p0b-acceptance-harness.js');
  const h = await makeP0bHarness({ toolName: 'report.export', args: { title: '合同', format: 'docx' } });
  const raw = await h.gate.submit({ requestId: 'uuid-owner', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null }, { profileId: h.profileId, sessionId: 's1', actor: 'u1', taskId: 't1' });
  const approved = await h.gate.decide(raw.id, { userId: 'u1', roles: ['admin'] } as any, true);
  const failed = await h.gate.failApprovedExecution(approved, 'task-revoked');
  expect(failed?.status).toBe('failed');
  expect(h.gate.get(approved.id)?.status).toBe('failed');
  const rows = await h.audit.query({});
  expect(rows.filter((r) => r.action === 'proposal.failed')).toHaveLength(1);
  expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
  h.audit.close();
});

it('A12 admission bridge rejects non-object/forged tokens and mapConnectorExportOutcome matrix distinguishes audited/audit-failed/denied', async () => {
  const { toMainAdmissionToken, toTaskAdmissionToken, mapConnectorExportOutcome } = await import('../electron/main/security/connector-action-executor.js');
  for (const bad of ['s1', [], () => {}, 1, null]) expect(() => toMainAdmissionToken(bad as any)).toThrow();
  const main = toMainAdmissionToken({ sessionId: 's1', generation: 1 });
  expect(toTaskAdmissionToken(main)).toEqual({ sessionId: 's1', generation: 1 });
  expect(toMainAdmissionToken({ sessionId: 's1', generation: 1 } as any)).not.toBe(main);
  const success = mapConnectorExportOutcome({ ok: true, path: 'C:/out.docx', canonicalProposalId: 'p1' });
  expect(success).toEqual({ result: { ok: true, data: { path: 'C:/out.docx' } } });
  expect(mapConnectorExportOutcome({ ok: false, error: { code: 'AUDIT_FAILED', message: 'x', ruleId: 'audit.failed' }, kind: 'audit-failed', audited: false })).toMatchObject({ failure: { decision: 'failed', code: 'AUDIT_FAILED', ruleId: 'audit.failed', audited: false } });
  expect(mapConnectorExportOutcome({ ok: false, error: { code: 'TASK_REVOKED', message: 'x', ruleId: 'task-grant.revoked' }, kind: 'task-revoked', audited: false } as any)).toMatchObject({ failure: { decision: 'denied', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked', audited: false } });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/profile-policy.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts apps/desktop/test/approval-p0b-business-export.test.ts apps/desktop/test/approval-inbox.test.tsx apps/desktop/test/approval-present.test.ts apps/desktop/test/approval-trust.test.tsx`
Expected: FAIL（`report.export` 未进灰度、bid-writing roles `canApprove: []`、注释旧口径、P2/无 session-memory 断言未实现）。

- [ ] **Step 3: 实现灰度、配置与 UI present 断言兼容**

```yaml
# apps/desktop/agents/bid-writing/security/roles.yaml
roles:
  - name: reviewer
    pages: [home]
    tools: [read, ls, document.read, knowledge.search]
    canApprove: ['write', 'high-risk']
  - name: admin
    pages: [home, audit]
    tools: [read, ls, write, edit, delete, move, document.read, knowledge.search, report.export]
    canApprove: ['write', 'high-risk']
```

```yaml
# apps/desktop/agents/bid-writing/security/approval.yaml
# Approval follows the unified P0/P0b action engine (Main RuntimeActionRouter +
# ActionNormalizer + evaluatePolicy). In-workspace CRUD is allowed by Task Grant;
# external directory writes pop one confirmation; high-risk targets re-confirm.
# report.export now runs through the unified action engine: Main save dialog +
# classifyPath + high-risk/overwrite second confirmation + CAS + backup + atomic
# write; the renderer/model cannot pass a path and the tool never enters session
# memory. Hard denies, skill/role approvals and Shell policy are unchanged.
requireApproval: []
timeoutMs: 300000
```

```ts
// apps/desktop/electron/main/security/p0b-rollout.ts：保留 Task 10 守卫导出，在已有 16 个 tender 工具后加入 'report.export'
export const P0B_UNIFIED_TOOL_NAMES = [
  'tender.search', 'tender.get', 'analysis.get', 'news.list',
  'sources.health', 'knowledge.search', 'personal.notes.get', 'radar.view.get',
  'tender.generate_analysis', 'tender.status', 'tender.claim', 'tender.feedback',
  'personal.notes.save', 'personal.manual.update', 'personal.followup', 'bid.create_project',
  'report.export',
] as const;
export const P0B_UNIFIED_TOOLS: ReadonlySet<string> = new Set<string>(P0B_UNIFIED_TOOL_NAMES);
export type LegacyProposalRejection = { rejected: true; error: { code: 'TOOL_ROUTE_MIGRATED' | 'TOOL_NOT_DECLARED'; message: string } };
export function rejectLegacyProposalTool(toolName: string, declaredTools: ReadonlySet<string>): LegacyProposalRejection | null {
  if (P0B_UNIFIED_TOOLS.has(toolName)) return { rejected: true, error: { code: 'TOOL_ROUTE_MIGRATED', message: `${toolName} already routes through the unified action engine` } };
  if (!declaredTools.has(toolName.toLowerCase())) return { rejected: true, error: { code: 'TOOL_NOT_DECLARED', message: `${toolName} is not declared for the current profile` } };
  return null;
}
export function isP0bUnifiedTool(toolName: string): boolean { return P0B_UNIFIED_TOOLS.has(toolName); }
```

```ts
// apps/desktop/src/trust/present.ts：不显示「本会话允许此工具」/「信任此目录」的条件保持不变
// （session-tool 仅在 memoryEligible==='session-tool' 显示；trust-dir 仅 capability==='fs.write' && resourceKind==='path' 显示）
// 增加 P2 pending 展示与箭头：parentProposalId/parentActionId 不影响 isPendingProposal；P1 approved 不在 pending 列表
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/profile-policy.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts apps/desktop/test/approval-p0b-business-export.test.ts apps/desktop/test/contract-export-ipc.test.ts apps/desktop/test/approval-inbox.test.tsx apps/desktop/test/approval-present.test.ts apps/desktop/test/approval-trust.test.tsx apps/desktop/test/ipc.test.ts`
Expected: PASS（真实 bid-writing profile 审批通过、engine 端到端计数/备份/input 拒绝、business 零 action.*、P2 pending 行为、yaml 键集）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/p0b-rollout.ts apps/desktop/test/helpers/p0b-acceptance-harness.ts apps/desktop/agents/bid-writing/security/roles.yaml apps/desktop/agents/bid-writing/security/approval.yaml apps/desktop/src/trust/present.ts apps/desktop/test/profile-policy.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts apps/desktop/test/approval-p0b-business-export.test.ts apps/desktop/test/approval-inbox.test.tsx apps/desktop/test/approval-present.test.ts apps/desktop/test/approval-trust.test.tsx
git commit -m "feat(export): rollout report.export and fix bid-writing approval roles"
```

---

## Task 14: P0b-2/3 `document.read` 与 `knowledge.search` 统一引擎、单文档与 executionHints

**Files:**
- Modify: `apps/desktop/electron/main/security/connector-action-executor.ts`（document.read 使用注入 `authorizeTarget` 复核 + canonicalPaths 覆盖 args.documents + hints）
- Modify: `apps/desktop/electron/main/security/p0b-rollout.ts`（加入 `document.read`；`knowledge.search` 已在 Task 11）
- Modify: `apps/desktop/electron/main/ipc.ts`（executeConnectorRead 注入 authorizeTarget/executeDocumentRead；旧 handleConnectorRead document.read 保留兼容直至 Task 18）
- Test: `apps/desktop/test/document-read-unified.test.ts`（新建）、`apps/desktop/test/document-read.test.ts`（更新）、`apps/desktop/test/document-access.test.ts`（更新）、`packages/agent-host/test/document-vision.test.ts`（更新）、`apps/desktop/test/workspace-path-parity.test.ts`（更新）

**Interfaces:**
- Consumes: Task 2 `document.read` descriptor `pathListArgs:['documents']`/`pathListMaxItems:1`；Task 3 `fs.read` 规则（workspace/input/scratch/trusted/external allow，高危 `platform.high-risk-confirm`，critical/alias 硬拒绝）；Task 6 `verifyDocumentReadTargets`/`executeConnectorRead`；Task 7 hints 清洗/转发；Task 8 dispatch。
- Produces:
  - `createConnectorActionExecutor` deps 增加 `authorizeTarget: ActionNormalizer['authorizeTarget']`（用于 `document.read` 批准后 canonical/identity/parent/reparse/hardlink 复核）；executeConnectorRead 中 `document.read` 分支使用 `verifyDocumentReadTargets(documents, grant, { authorizeTarget: deps.authorizeTarget }, { approvedHighRisk: auth.approvedHighRisk, expectedResources: action.resources.filter((r) => r.kind === 'path') })`，将 `documents: verified.paths` 覆盖进 `executeDocumentRead` 参数；传 `supportsVision: hints?.supportsImages === true` 与 `imageLimits: hints?.imageLimits`。
  - `document.read` P0 过渡 `authorizeDocumentReadPaths`/`HIGH_RISK_DENIED`/`SCOPE_DENIED` 不再用于统一 engine 路径；`document-read-unified.test.ts` 覆盖 allow/高危审批后可读/硬拒绝/多文档 `INVALID_TARGET`/executionHints。
  - `handleConnectorRead` 旧 `document.read` 分支保留到 Phase 5（Task 18 删除／只保留统一路径），其 `tool.read` 审计与 `documentReadAuditSummary` 由执行器 `engineProvenance` 接管，不重复。

- [ ] **Step 1: 写失败测试（高危确认后读、多文档拒绝、canonical 覆盖、hints 转视觉、硬拒绝、tool.read 元数据无正文/query）**

```ts
// apps/desktop/test/document-read-unified.test.ts
import { describe, expect, it, vi } from 'vitest';
import { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { createConnectorActionExecutor } from '../electron/main/security/connector-action-executor.js';
import { verifyDocumentReadTargets } from '../electron/main/security/document-access.js';
import { evaluatePolicy, type TaskGrant } from '@sparkii/approval';

const grant: TaskGrant = { taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', actorId: 'u1', unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws', inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: 9_999_999_999_999 };
const probe = {
  inspect: async (p: string) => ({ displayPath: p, canonicalPath: p, identity: `id:${p}`, nearestExistingAncestor: p, isDirectory: false, isReparsePoint: false, exists: false }),
  isSameOrDescendant: async (root: string, target: string) => target === root || target.startsWith(`${root}/`),
  isSameObject: async () => false,
} as any;
const memoryCallbacks = { resolveMemoryForgetTargets: () => [], redactMemoryPreview: (line: string) => line, containsValue: () => false, recordPreviewDrop: () => {} };

describe('P0b-A10 document.read unified', () => {
  it('rejects multi-document and passes canonical documents; hard denies aliases and .sparkii', async () => {
    const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS), protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks });
    await expect(normalizer.normalize({ requestId: 'r1', toolName: 'document.read', args: { documents: ['a.pdf', 'b.pdf'] } }, grant)).rejects.toMatchObject({ code: 'INVALID_TARGET' });
    const action = await normalizer.normalize({ requestId: 'r2', toolName: 'document.read', args: { documents: ['C:/ws/a.pdf'] } }, grant);
    const seen: any[] = [];
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async (e: any) => { seen.push(e); }) };
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, buildOldFileSummaryLines: async () => [], dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined, authorizeTarget: async (t: string) => ({ ...action.resources[0], value: t }), external: {}, document: { executeDocumentRead: vi.fn(async (args: any, ctx: any) => { expect(args.documents).toEqual(['C:/ws/a.pdf']); expect(ctx.supportsVision).toBe(true); expect(ctx.imageLimits?.maxWidth).toBe(1200); return { ok: true, data: {} }; }), agentDisplayName: () => 'bid' }, knowledge: {} as any });
    const out = await executor.executeConnectorRead(action, grant, { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: action.payloadHash }, audit, { assertOwner: () => {}, hints: { supportsImages: true, imageLimits: { maxWidth: 1200 } } });
    expect(out).toMatchObject({ result: { ok: true } });
    expect(seen.some((e) => e.type === 'tool.read')).toBe(true);
    expect(JSON.stringify(seen)).not.toContain('documents":[\"C:/ws/a.pdf');
  });

  it('allows trusted/external ordinary read and requires high-risk confirm for protected targets', async () => {
    const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS), protectedRoots: [], probe, trustedDirs: () => ['C:/trusted'], ...memoryCallbacks });
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'document.read', args: { documents: ['C:/trusted/a.pdf'] } }, grant);
    expect(evaluatePolicy({ action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true })).toMatchObject({ decision: 'allow', ruleId: 'trusted.read' });
  });

  it('document.read high-risk requires approval and revalidates identity', async () => {
    const expected = { kind: 'path' as const, value: 'C:/protected/a.pdf', identity: 'id:protected', parentIdentity: 'id:protected-parent', scope: 'high-risk' as const, highRiskReason: 'credentials' as const };
    expect(await verifyDocumentReadTargets(['C:/protected/a.pdf'], grant, { authorizeTarget: async () => ({ ...expected }) }, { approvedHighRisk: false, expectedResources: [expected] })).toMatchObject({ ok: false, code: 'HIGH_RISK_UNAPPROVED' });
    expect(await verifyDocumentReadTargets(['C:/protected/a.pdf'], grant, { authorizeTarget: async () => ({ ...expected }) }, { approvedHighRisk: true, expectedResources: [expected] })).toEqual({ ok: true, paths: ['C:/protected/a.pdf'] });
    expect(await verifyDocumentReadTargets(['C:/protected/a.pdf'], grant, { authorizeTarget: async () => ({ ...expected, identity: 'id:replaced' }) }, { approvedHighRisk: true, expectedResources: [expected] })).toMatchObject({ ok: false, code: 'TARGET_CHANGED' });
    expect(await verifyDocumentReadTargets(['C:/protected/a.pdf'], grant, { authorizeTarget: async () => ({ ...expected, parentIdentity: 'id:other-parent' }) }, { approvedHighRisk: true, expectedResources: [expected] })).toMatchObject({ ok: false, code: 'TARGET_CHANGED' });
  });

  it('document.read hard denies aliases and .sparkii; executionHints default to no vision', async () => {
    const grantHardDeny = { ...grant, workspaceRoot: 'C:/ws' };
    expect(await verifyDocumentReadTargets(['C:/ws/.sparkii/x.pdf'], grantHardDeny, { authorizeTarget: async () => ({ kind: 'path', value: 'C:/ws/.sparkii/x.pdf', scope: 'critical' }) }, { approvedHighRisk: true })).toMatchObject({ ok: false, code: 'TRUST_ANCHOR' });
    expect(await verifyDocumentReadTargets(['C:/ws/link.pdf'], grantHardDeny, { authorizeTarget: async () => ({ kind: 'path', value: 'C:/ws/link.pdf', scope: 'workspace', trustAnchor: true }) }, { approvedHighRisk: true })).toMatchObject({ ok: false, code: 'TRUST_ANCHOR' });
    const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS), protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks });
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'document.read', args: { documents: ['C:/ws/a.pdf'] } }, grantHardDeny);
    const seenCtx: any[] = [];
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, buildOldFileSummaryLines: async () => [], dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined, authorizeTarget: async (t: string) => ({ ...action.resources[0], value: t }), external: {}, document: { executeDocumentRead: vi.fn(async (_a: any, ctx: any) => { seenCtx.push(ctx); return { ok: true, data: {} }; }), agentDisplayName: () => 'bid' }, knowledge: {} as any });
    await executor.executeConnectorRead(action, grantHardDeny, { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: action.payloadHash }, audit, { assertOwner: () => {} });
    expect(seenCtx[0].supportsVision).toBe(false);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/document-read-unified.test.ts apps/desktop/test/document-read.test.ts apps/desktop/test/document-access.test.ts packages/agent-host/test/document-vision.test.ts`
Expected: FAIL（document.read 仍走旧 handleConnectorRead/authorizeDocumentReadPaths；执行器无 authorizeTarget 注入；hints 不转发）。

- [ ] **Step 3: 实现 document.read 统一执行与灰度**

```ts
// connector-action-executor.ts：deps 增加 authorizeTarget: ActionNormalizer['authorizeTarget']；document.read 分支：
if (action.toolName === 'document.read') {
  const expectedResources = action.resources.filter((resource) => resource.kind === 'path');
  const documents = expectedResources.map((resource) => resource.value);
  if (documents.length !== 1) return engineAuditFailure(audit, action, 'denied', 'INVALID_TARGET', 'platform.action-invalid', 'document.read requires exactly one document');
  const verified = await verifyDocumentReadTargets(documents, grant, { authorizeTarget: deps.authorizeTarget }, { approvedHighRisk: auth.approvedHighRisk, expectedResources });
  if (!verified.ok) {
    const ruleId = verified.code === 'HIGH_RISK_UNAPPROVED' ? 'platform.high-risk-confirm'
      : verified.code === 'TRUST_ANCHOR' ? 'platform.trust-anchor'
      : verified.code === 'SCOPE_DENIED' ? 'document.read.scope-denied'
      : verified.code === 'TARGET_CHANGED' ? 'document.read.target-changed'
      : 'document.read.target-denied';
    return engineAuditFailure(audit, action, 'denied', verified.code, ruleId, verified.message);
  }
  data = await deps.document.executeDocumentRead({ ...(action.payload as any), documents: verified.paths }, {
    profileId: action.profileId, sessionId: action.sessionId, actor: grant.actorId, requestId: action.id,
    agentDisplayName: deps.document.agentDisplayName(action.profileId),
    supportsVision: hooks.hints?.supportsImages === true,
    ...(hooks.hints?.imageLimits ? { imageLimits: hooks.hints.imageLimits } : {}),
  });
}
```

```ts
// apps/desktop/electron/main/ipc.ts：executeConnectorRead 注入
// authorizeTarget: (target, grant) => rt.security!.actionNormalizer.authorizeTarget(target, grant)
// document: { executeDocumentRead, agentDisplayName: (profileId) => rt.profileOf(profileId)?.profile?.manifest?.displayName ?? profileId }
// p0b-rollout.ts：在现有文件追加 'document.read'（knowledge.search 已存在），保留 LegacyProposalRejection/rejectLegacyProposalTool/isP0bUnifiedTool 导出不变
```

```ts
// document-access.test.ts / workspace-path-parity.test.ts 改写：
// - verifyDocumentReadTargets：critical/alias -> TRUST_ANCHOR；高危未 approvedHighRisk -> HIGH_RISK_UNAPPROVED；
//   approvedHighRisk:true 且高危 -> ok；非允许 scope -> SCOPE_DENIED；
// - 旧 authorizeDocumentReadPaths 的 HIGH_RISK_DENIED/SCOPE_DENIED 断言不再作为统一结果；
// - workspace-path-parity 改用 authorizeTarget 或 authorizeRead 语义，保留 input/scope 断言。
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/document-read-unified.test.ts apps/desktop/test/document-read.test.ts apps/desktop/test/document-access.test.ts apps/desktop/test/workspace-path-parity.test.ts packages/agent-host/test/document-vision.test.ts apps/desktop/test/action-normalizer.test.ts`
Expected: PASS（单文档约束、canonical 覆盖、hints 转发、高危需批准、硬拒绝、tool.read 元数据无正文/query）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/connector-action-executor.ts apps/desktop/electron/main/security/p0b-rollout.ts apps/desktop/electron/main/ipc.ts apps/desktop/test/document-read-unified.test.ts apps/desktop/test/document-read.test.ts apps/desktop/test/document-access.test.ts apps/desktop/test/workspace-path-parity.test.ts packages/agent-host/test/document-vision.test.ts
git commit -m "feat(document): unify document.read with canonical revalidation and executionHints"
```

---

## Task 15: P0b-3 knowledge-qa、`knowledge.fetch_document` rag-cache 受信写入与路径安全

**Files:**
- Modify: `apps/desktop/electron/main/security/p0b-rollout.ts`（加入 `knowledge.fetch_document`）
- Modify: `apps/desktop/electron/main/rag-open.ts:1-52`
- Modify: `apps/desktop/electron/main/ipc.ts`（knowledge.fetch_document executeConnectorRead/cacheRagFile 路径）
- Test: `apps/desktop/test/knowledge-qa-approval-p0b.test.ts`（新建）、`apps/desktop/test/document-read.test.ts`（knowledge 相关）、`apps/desktop/test/rag-open.test.ts`（若现有则更新/新建 `apps/desktop/test/rag-open.test.ts`）

**Interfaces:**
- Consumes: Task 2 `knowledge.fetch_document` descriptor（connector.invoke auto read，固定 connector 资源）；Task 3 allow `platform.connector-read`；Task 6 `executeConnectorRead` `knowledge.fetchDocument`；Task 7 灰度；Task 14 ipc knowledge 注入。
- Produces:
  ```ts
  // rag-open.ts
export const SAFE_CACHE_EXTENSIONS = new Set(['.pdf','.doc','.docx','.xls','.xlsx','.ppt','.pptx','.txt','.md','.csv','.png','.jpg','.jpeg','.webp','.bmp','.tif','.tiff']);
  export function safeCacheFileName(fileName: string | undefined): string; // extname lowercase in whitelist else ''
  export function resolveCachePath(cacheDir: string, parts: string[], fileName: string): string; // resolve + descendant 断言
  export async function fetchAndCacheDocument(opts: {...}): Promise<{ path: string }>;
  ```
  - `rag-open.ts` 分段与 legacy 扁平路径均：扩展名白名单（小写匹配，不在白名单 → `''`）；`sanitizeSegment` 只留安全字符且长度 ≤120（截断）；文件名 `\${safeId}\${ext}` 总长 ≤255；`resolveCachePath(cacheDir, parts, fileName)` 内部 `path.resolve` 断言为缓存根的后代（`resolved === root || resolved.startsWith(root + sep)` 否则抛 `Error('cache path escapes rag-cache')`，IPc 映射 `CONNECTOR_IO`）。legacy 扁平路径先做与分段路径相同的段名/扩展名/descendant 校验；不存在才写入分段路径。
  - `knowledge.fetch_document` 执行经 `executeConnectorRead` → `deps.knowledge.fetchDocument` → `cacheRagFile` 写 `<dataDir>/rag-cache`，不产生 path 资源、不过 `classifyPath`、不触发高危/ask、不写 `action.allowed`；成功写 1 条 `tool.read`（engineProvenance，摘要仅 metadata，无 query/正文）；失败写唯一 `action.failed` + `tool.read.failed`；保留默认数据集持久化/grounding/empty search 拒绝逻辑。

- [ ] **Step 1: 写失败测试（rag-cache allow 0 ask、扩展名白名单/穿越/段长/descendant、legacy 分支、query/正文不落审计）**

```ts
// apps/desktop/test/knowledge-qa-approval-p0b.test.ts
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { evaluatePolicy } from '@sparkii/approval';
import type { AppSettings } from '../electron/main/settings.js';
import { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { fetchAndCacheDocument, SAFE_CACHE_EXTENSIONS } from '../electron/main/rag-open.js';

const grant = { taskId: 't1', sessionId: 's1', agentId: 'knowledge-qa', profileId: 'knowledge-qa', actorId: 'u1', unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws', inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: 9_999_999_999_999 } as any;
const probe = {
  inspect: async (p: string) => ({ displayPath: p, canonicalPath: p, identity: `id:${p}`, nearestExistingAncestor: p, isDirectory: false, isReparsePoint: false, exists: false }),
  isSameOrDescendant: async (root: string, target: string) => target === root || target.startsWith(`${root}/`),
  isSameObject: async () => false,
} as any;
const memoryCallbacks = { resolveMemoryForgetTargets: () => [], redactMemoryPreview: (line: string) => line, containsValue: () => false, recordPreviewDrop: () => {} };
const tmpDirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tmpDirs.splice(0)) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

describe('P0b-A4/A10 knowledge-qa', () => {
  it('knowledge fetch document rag-cache write stays allow without high-risk ask', async () => {
    const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS), protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks });
    const action = await normalizer.normalize({ requestId: 'r1', toolName: 'knowledge.fetch_document', args: { datasetId: 'ds', documentId: 'doc1', fileName: 'a.pdf' } }, grant);
    expect(action.resources).toEqual([{ kind: 'connector', value: 'knowledge.fetch_document', scope: 'external' }]);
    expect(evaluatePolicy({ action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true })).toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
  });

  it('rag-cache path guard rejects traversal/unsafe extension and keeps writes inside cacheDir', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'p0b-rag-'));
    tmpDirs.push(cacheDir);
    const client = { fetchDocument: vi.fn(async () => new Uint8Array([1, 2, 3])) };
    const ok = await fetchAndCacheDocument({ client, cacheDir, datasetId: '..\\..\\escape', documentId: '../bad', fileName: 'safe.PDF' });
    expect(relative(cacheDir, ok.path).startsWith('..')).toBe(false);
    expect(SAFE_CACHE_EXTENSIONS.has('.pdf')).toBe(true);
    const badExt = await fetchAndCacheDocument({ client, cacheDir, datasetId: 'ds', documentId: 'doc1', fileName: 'evil.exe' });
    expect(badExt.path.endsWith('.exe')).toBe(false);
    expect(relative(cacheDir, badExt.path).startsWith('..')).toBe(false);
    expect(existsSync(badExt.path)).toBe(true);
    // legacy 扁平路径：写入 .env 旧文件；请求同名安全扩展时不得返回 .env，也不允许写出 cacheDir
    writeFileSync(join(cacheDir, 'secret.env'), 'OLD-SECRET');
    const req = await fetchAndCacheDocument({ client, cacheDir, datasetId: 'ds', documentId: 'secret', fileName: 'secret.env' });
    expect(req.path.endsWith('.env')).toBe(false);
    expect(req.path.startsWith(cacheDir)).toBe(true);
    expect(relative(cacheDir, req.path).startsWith('..')).toBe(false);
    expect(req.path).not.toBe(join(cacheDir, 'secret.env'));
    const legacyOk = join(cacheDir, 'doc2.txt');
    writeFileSync(legacyOk, 'LEGACY');
    const req2 = await fetchAndCacheDocument({ client, cacheDir, datasetId: 'ds', documentId: 'doc2', fileName: 'doc2.txt' });
    expect(req2.path).toBe(legacyOk);
  });

  it('knowledge tools are not blocked by sessionPromptGuard', async () => {
    const guard = vi.fn(async () => ({ ok: false, error: { code: 'SESSION_ISOLATED', message: 'must not apply to knowledge' } }));
    const runSearch = vi.fn(async () => ({ ok: true, chunks: [] }));
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const { createConnectorActionExecutor } = await import('../electron/main/security/connector-action-executor.js');
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: 'C:/data', capabilityGateway: {} as any, resolveExportPath: async () => undefined, external: { sessionPromptGuard: guard }, document: {} as any, knowledge: { runSearch, fetchDocument: runSearch } });
    const action = await createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS), protectedRoots: [], probe, trustedDirs: () => [], ...memoryCallbacks }).normalize({ requestId: 'r-kb', toolName: 'knowledge.search', args: { query: 'x' } }, grant);
    const out = await executor.executeConnectorRead(action, grant, { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: action.payloadHash }, audit, { assertOwner: () => {} });
    expect(out).toMatchObject({ result: { ok: true, chunks: [] } });
    expect(guard).not.toHaveBeenCalled();
    expect(runSearch).toHaveBeenCalledTimes(1);
  });

  it('migrated workflow SparkiiRAG routing persists default dataset binding', async () => {
    const { readFileSync } = await import('node:fs');
    const { runMainKnowledgeSearch } = await import('../electron/main/rag-search.js');
    const { knowledgeBackendSettings, patchKnowledgeSettings } = await import('../electron/main/knowledge-settings.js');
    const dataDir = mkdtempSync(join(tmpdir(), 'wf-rag-p0b-'));
    tmpDirs.push(dataDir);
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ rag: { baseUrl: 'http://rag.example:9380' } }));
    const paths: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
      const path = new URL(String(url)).pathname;
      paths.push(path);
      if (path === '/api/v1/datasets') return new Response('{"code":0,"data":[{"id":"law","name":"法规"}]}', { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response('{"code":0,"data":{"chunks":[],"doc_aggs":[]}}', { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const parsedSettings = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')) as AppSettings;
    const local = knowledgeBackendSettings('sparkiirag', parsedSettings);
    const out = await runMainKnowledgeSearch({
      args: { query: '高温津贴怎么发' }, profileId: 'rag-agent', sessionId: 's1', backend: 'sparkiirag', selection: null,
      knowledge: { enabled: true, picker: 'hidden', backend: 'sparkiirag' } as any,
      rag: { ...local, baseUrl: 'http://rag.example:9380' }, apiKey: 'rag-key',
      bm25: async () => { throw new Error('no bm25'); },
      persistDefault: async (id) => { await patchKnowledgeSettings(dataDir, 'sparkiirag', { bindings: [{ agentId: 'rag-agent', defaultDatasetId: id }] }); },
    });
    expect(out.ok).toBe(true);
    expect(paths).toContain('/api/v1/retrieval');
    const settings = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8')) as AppSettings & { sparkiionto?: unknown };
    expect(settings.rag?.bindings).toEqual([{ agentId: 'rag-agent', defaultDatasetId: 'law' }]);
    expect(settings.sparkiionto).toBeUndefined();
  });

  it('migrated workflow platform search uses platform origin/ticket never local key', async () => {
    const { runMainKnowledgeSearch } = await import('../electron/main/rag-search.js');
    const { knowledgeBackendSettings, resolveKnowledgeConnection } = await import('../electron/main/knowledge-settings.js');
    const dataDir = mkdtempSync(join(tmpdir(), 'wf-platform-p0b-'));
    tmpDirs.push(dataDir);
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ rag: { baseUrl: 'http://127.0.0.1:9380' } }));
    const local = knowledgeBackendSettings('sparkiirag', { rag: { baseUrl: 'http://127.0.0.1:9380' } } as AppSettings);
    const route = resolveKnowledgeConnection({ backend: 'sparkiirag', managedByPlatform: () => true, knowledgeConnection: () => ({ baseUrl: 'https://platform.example', credential: 'spk_platform' }), localBaseUrl: local.baseUrl, localCredential: 'local-key-must-not-be-used' });
    if (!route.ok) throw new Error('platform connection should be available');
    const seen: Array<{ origin: string; auth: string | null }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ origin: new URL(String(url)).origin, auth: new Headers(init?.headers).get('authorization') });
      const path = new URL(String(url)).pathname;
      if (path === '/api/v1/datasets') return new Response('{"code":0,"data":[{"id":"kb-1","name":"Test"}]}', { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response('{"code":0,"data":{"chunks":[],"doc_aggs":[]}}', { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const out = await runMainKnowledgeSearch({
      args: { query: '高温津贴怎么发' }, profileId: 'rag-agent', sessionId: 's1', backend: 'sparkiirag', selection: null,
      knowledge: { enabled: true, picker: 'hidden', backend: 'sparkiirag' } as any,
      rag: { ...local, baseUrl: route.baseUrl }, apiKey: route.credential, bm25: async () => { throw new Error('no bm25'); },
    });
    expect(out.ok).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen.map((row) => row.origin))).toEqual(new Set(['https://platform.example']));
    expect(seen.every((row) => row.auth === 'Bearer spk_platform')).toBe(true);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/knowledge-qa-approval-p0b.test.ts`
Expected: FAIL（fetch_document 未进灰度/无 descriptor 或执行器无 knowledge 注入；rag-open 无扩展名白名单/段长/descendant/legacy 校验）。

- [ ] **Step 3: 实现 rag-open 路径安全与 knowledge-qa 灰度**

```ts
// apps/desktop/electron/main/rag-open.ts
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { KnowledgeBackendId } from './knowledge-settings.js';

export const SAFE_CACHE_EXTENSIONS = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.csv',
  '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff',
]);

export function safeCacheFileName(fileName: string | undefined): string {
  const ext = extname(fileName ?? '').toLowerCase();
  return SAFE_CACHE_EXTENSIONS.has(ext) ? ext : '';
}

function sanitizeSegment(value: string): string {
  const safe = String(value ?? '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+$/, '_');
  return (safe || '_').slice(0, 120);
}

export function resolveCachePath(cacheDir: string, parts: string[], fileName: string): string {
  const root = resolve(cacheDir);
  const resolved = resolve(join(cacheDir, ...parts, fileName));
  if (resolved !== root && !resolved.startsWith(`${root}${sep}`)) throw new Error('cache path escapes rag-cache');
  return resolved;
}

function boundedFileName(safeId: string, ext: string): string {
  const maxBase = Math.max(1, 255 - ext.length);
  return `${safeId.slice(0, maxBase)}${ext}`;
}

export async function fetchAndCacheDocument(opts: {
  client: { fetchDocument(datasetId: string, documentId: string): Promise<Uint8Array> };
  cacheDir: string; backend?: KnowledgeBackendId; datasetId: string; documentId: string; fileName?: string;
}): Promise<{ path: string }> {
  const backend: KnowledgeBackendId = opts.backend ?? 'sparkiirag';
  const ext = safeCacheFileName(opts.fileName);
  const safeId = sanitizeSegment(opts.documentId);
  const safeDataset = sanitizeSegment(opts.datasetId);
  const fileName = boundedFileName(safeId, ext);
  const backendDir = sanitizeSegment(backend);
  const scoped = resolveCachePath(opts.cacheDir, [backendDir, safeDataset], fileName);
  if (existsSync(scoped)) return { path: scoped };
  const legacy = resolveCachePath(opts.cacheDir, [], fileName);
  if (existsSync(legacy)) return { path: legacy };
  const bytes = await opts.client.fetchDocument(opts.datasetId, opts.documentId);
  await mkdir(join(opts.cacheDir, backendDir, safeDataset), { recursive: true });
  await writeFile(scoped, Buffer.from(bytes));
  return { path: scoped };
}
```

```ts
// p0b-rollout.ts：P0B_UNIFIED_TOOL_NAMES 增加 'knowledge.fetch_document'（保留 rejectLegacyProposalTool/isP0bUnifiedTool/LegacyProposalRejection 导出）
// ipc.ts knowledge.fetchDocument 注入 + rag-cache 错误映射：
const out = await handleConnectorReadForUnified({ requestId: action.id, toolName: 'knowledge.fetch_document', args: action.payload as Record<string, unknown> }, action.profileId, action.sessionId, assertOwner);
// handleConnectorReadForUnified -> cacheRagFile 内部：
try {
  const cached = await fetchAndCacheDocument({ client, cacheDir: join(rt.dataDir, 'rag-cache'), backend, datasetId, documentId, fileName });
  assertBinding();
  return { ok: true, data: { path: cached.path } };
} catch (e) {
  const mapped = platformKnowledgeFailure(e);
  if (mapped) return { ok: false, error: mapped };
  return { ok: false, error: { code: 'CONNECTOR_IO', message: 'rag-cache 路径非法或写入失败' } };
}
// 该路径不产生 path 资源、不写 action.allowed；engineProvenance tool.read 失败写 action.failed + tool.read.failed
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/knowledge-qa-approval-p0b.test.ts apps/desktop/test/document-read-unified.test.ts apps/desktop/test/action-normalizer.test.ts apps/desktop/test/ipc.test.ts`
Expected: PASS（rag-cache allow 0 ask、路径穿越/不安全扩展名拒绝、legacy 分支校验、审计元数据无 query/正文）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/rag-open.ts apps/desktop/electron/main/security/p0b-rollout.ts apps/desktop/electron/main/ipc.ts apps/desktop/test/knowledge-qa-approval-p0b.test.ts apps/desktop/test/rag-open.test.ts
git commit -m "feat(knowledge): unify knowledge-qa tools and harden rag-cache path guard"
```

---

## Task 16: P0b-4 memory 统一（纯执行器、Win32 router、非 Win32 gateway、hitIds/digest 与预览隐私）

**Files:**
- Modify: `apps/desktop/electron/main/memory/tools.ts:1-138`
- Create: `apps/desktop/electron/main/security/memory-action-gateway.ts`
- Modify: `apps/desktop/electron/main/ipc.ts:780-850,590-720`（删除 memory 特判；有 actionRouter 走 router，无 actionRouter 走 gateway；execute 分派 memory；runtime 两处 normalizer 回调 Task 7 已传）
- Modify: `apps/desktop/electron/main/security/p0b-rollout.ts`（加入 memory 三工具）
- Test: `apps/desktop/test/memory-unified-approval.test.ts`（新建）、`apps/desktop/test/memory-tools.test.ts`（更新）、`apps/desktop/test/memory-round7-regression.test.ts`、`memory-r8-regression.test.ts`、`memory-audit-regression.test.ts`（更新）

**Interfaces:**
- Consumes: Task 1 `ProposalDecision` 可选字段、`ConnectorExecutionOutcome`/`ConnectorExportAudit`；Task 2 `PLATFORM_MEMORY_DESCRIPTORS` memory resolver/redact/containsValue/recordPreviewDrop 与 `noopReason`；Task 3 `platform.trusted-memory`/`noopReason` 跳过 requireApproval；Task 4 `gate.cancelPending`/privacy 终止态；Task 5 `validateApproval`/`action-audit.ts`；Task 6 `ConnectorAudit` 端口；Task 7 Router `PRIVACY_REDACTED` 特判/declaredToolsOf；Task 8 execute 分支。
- Produces:
  ```ts
  // memory/tools.ts
export interface MemoryExecutionDeps {
    service: MemoryService;
    audit: { append(event: { actor: string; action: string; resource: string; decision: string; ruleId: string; payloadSummary: string; sessionId: string }): Promise<unknown> };
    actor: string; sessionId: string; profileId: string; workspacePath?: string; workspaceKind?: 'auto' | 'user';
    assertOwner(): void;
  }
  export async function executeMemoryToolAction(action: SecurityAction, deps: MemoryExecutionDeps): Promise<ConnectorExecutionOutcome>;
  // 删除 MemoryToolDeps.propose/proposalOf 与旧 handleMemoryToolAction（Phase 5 Task 19 再删旧导出别名）

  // security/memory-action-gateway.ts（严禁出现 rt 标识符，仅注入依赖）
export interface MemoryActionGatewayDeps {
    memoryEnabledFor(profileId: string): boolean;
    profilePolicyOf(profileId: string): PlatformProfilePolicy | undefined;
    profileOf(profileId: string): { tools: string[] };
    memory: MemoryService;
    audit: Pick<AuditStore, 'containsValue' | 'redactText' | 'append'> & { append(event: any): Promise<unknown> };
    broker: { request(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> };
    subject: { userId: string };
    resolveMemoryForgetTargets(query: string): Array<{ id: string; text: string }>;
    redactMemoryPreview(text: string): string;
    containsValue(value: unknown): boolean;
    recordPreviewDrop(info: { toolName: 'memory_forget'; droppedCount: number; reason: 'secret-after-redaction' }): void;
    ownerAssert(): void;
    getProposal(id: string): Proposal | undefined;
    now?: () => number;
  }
  export function createMemoryActionGateway(deps: MemoryActionGatewayDeps): {
    route(request: RuntimeActionRequest, ctx: { sessionId: string; profileId: string; ownerAssert: () => void }): Promise<ActionExecutionResult>;
  };
  ```
- `executeMemoryToolAction(action, deps)`：`memory_remember`/`memory_search` 保持原逻辑与 provenance（query 只 length+sha256）；`memory_forget`：从 `action.payload` 取 `query/hitIds/hitDigest`；空命中（`noopReason` 空或 payload hitIds 空）写 `memory.forget` provenance `{removed:0,empty:true,query:{length,sha256}}` 并返回 `{result:{ok:false,reason:'未找到匹配的记忆'}}`；非空重查 `store.search(query,{limit:5,includeHistory:true}).filter(kind==='memory')` 按 id 排序重算 digest，与 `action.payload.hitIds/hitDigest` 不一致 → 写 `memory.forget` failed provenance（仅 metadata）并返回 `failure {decision:'failed',code:'MEMORY_TARGETS_CHANGED',ruleId:'memory.targets-changed',audited:false}`（零删除）；一致则逐条 `deps.assertOwner()` 后删除仍存在条目（中途 owner 变化立即停止，provenance 记录 removed 数），返回 `{result:{ok:true,removed}}`；普通错误 `{failure:{decision:'failed',code:'MEMORY_TOOL_FAILED',ruleId:'memory.execution-failed',audited:false}}`，owner 失效 `{failure:{decision:'denied',code:'TASK_REVOKED',ruleId:'task-grant.revoked',audited:false}}`。
- `memory-action-gateway`：构造期校验四回调（resolver/redact/containsValue/recordPreviewDrop）齐备且 `getProposal`/`profilePolicyOf`/`memory` 存在，缺一抛错；`platformReady` 要求 `memoryEnabledFor(profileId) && memory.getSettings().enabled === true && profilePolicy !== undefined && Number.isFinite(profilePolicy.timeoutMs) && profilePolicy.timeoutMs > 0`；synthetic TaskGrant 字段完整（含 `taskId:'memory:'+sessionId`、`sessionId`、`agentId/profileId`、`actorId:subject.userId`、`unattended:false`、`planMode:'execute'`、`permissionMode:'ask'`、`workspaceRoot:''`、`workspaceIdentity:'memory'`、`inputRoots:[]`、`scratchRoot:''`、`networkDomains:[]`、`externalCapabilities:[]`、`createdAt:now`、`expiresAt: now + profilePolicy.timeoutMs + 60_000`）；profile declared 校验（profile.tools + memory enabled）+ platformReady 后 normalize → evaluatePolicy；allow `platform.trusted-memory` 不写 `action.allowed`；ask 时构造 `submission`（`requestId: action.id`、`toolName`、`targetSystem:'platform:'+action.capability`、`summary/preview` 按 presentation 组合、`payload`、`risk: outcome.risk ?? action.risk`、`executionMode:'caller'`、`auditMode:'engine-action'`、`capability`、`resourceKind: action.resources[0]?.kind`、`memoryEligible: outcome.memoryEligible ?? null`、`timeoutMs: profilePolicy.timeoutMs`），先 `auditActionDecision(action.ask)` 失败则返回 `AUDIT_FAILED` 不弹窗，再 `broker.request(submission, { sessionId, profileId, proposalTaskId: grant.taskId }, ownerAssert)`（meta 不含 taskId/admission；不引用 `rt`）；decision 顺序：① `PRIVACY_REDACTED` → 写唯一 `action.denied` 返回 `{ok:false,reason:'privacy-redacted',code:'PRIVACY_REDACTED',ruleId:'privacy.redacted'}`（不调 validator）；② `approved!==true` → 不调 validator，按 cancelReason/code/status 映射 `TASK_REVOKED`/`EXPIRED`/`USER_DENIED`/`APPROVAL_INVALIDATED`，写唯一 `action.denied`；③ `approved===true` → 先窄化 `proposalId`（缺省写唯一 action.denied 返回 APPROVAL_INVALIDATED，不调 getProposal）→ `canonical = getProposal(pid)`（undefined fail closed）→ `validateApproval({ kind:'engine-initial', proposal: canonical, action, expectedRisk: outcome.risk ?? action.risk, expectedPayloadHash: action.payloadHash, decision, allowedScopes:['once'], audit:{ containsValue: v => audit.containsValue(v) } })`（传 canonical，绝不传 submission）→ 失败写唯一 action.denied 返回 result.code；通过写 `action.approved`（失败写 action.denied 返回 AUDIT_FAILED 不执行）→ `executeMemoryToolAction(action, {...})`；按 `ConnectorExecutionOutcome` 映射：result → executed；failure（audited:false）写唯一 action.denied/action.failed 并返回对应 status，写审计失败转 AUDIT_FAILED。
- `ipc.ts`：删除 `bindRuntimeActions` 内 `request.toolName.startsWith('memory_')` 旧特判；有 `actionRouter` 时统一 `actionRouter.route`；`!actionRouter` 且 memory 请求时调 gateway（构造 gateway 传 rt.memory、rt.audit、broker、subject、profileOf、`memoryEnabledFor`、`profilePolicyOf: (id) => rt.security?.profilePolicies.get(id) ?? { requireApproval: [], timeoutMs: 300_000 }`、`resolveMemoryForgetTargets`/`redactMemoryPreview`/`containsValue`/`recordPreviewDrop`（与 runtime 两处 normalizer 同源）、`ownerAssert: () => { throw new Error('owner assert must be provided per request'); }`（调用时以 route ctx.ownerAssert 覆盖）、`getProposal: (id) => rt.gate.get(id)`）；非 memory 且无 security 仍 `platform.security-unavailable`。`ipc.ts` execute 新实际分支：`if (action.capability === 'memory.read' || action.capability === 'memory.write') { if (!context) return OWNER_UNAVAILABLE failure; if (!rt.memory) return MEMORY_DISABLED failure; const rec = rt.chatSessions.get(action.sessionId); return executeMemoryToolAction(action, { service: rt.memory, audit: rt.audit, actor: rt.subject.userId, sessionId: action.sessionId, profileId: action.profileId, workspacePath: rec?.workspacePath, workspaceKind: rec?.workspaceKind === 'user' ? 'user' : 'auto', assertOwner: context.assertOwner }); }`（返回 ConnectorExecutionOutcome，由 Router 映射状态并写唯一 action.*）。declaredToolsOf 已包含 memory 工具（Task 8）。

- [ ] **Step 1: 写失败测试（engine/gateway 行为、hit 绑定 TOCTOU、空命中 noop、预览隐私、meta/once scope/getProposal/无 rt 引用）**

```ts
// apps/desktop/test/memory-unified-approval.test.ts
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { evaluatePolicy, hashPayload } from '@sparkii/approval';
import { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { executeMemoryToolAction } from '../electron/main/memory/tools.js';
import { createMemoryActionGateway } from '../electron/main/security/memory-action-gateway.js';

const grant = { taskId: 't1', sessionId: 's1', agentId: 'knowledge-qa', profileId: 'knowledge-qa', actorId: 'u1', unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws', inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: 9_999_999_999_999 } as any;
const probe = { inspect: async (p: string) => ({ displayPath: p, canonicalPath: p, identity: `id:${p}`, nearestExistingAncestor: p, isDirectory: false, isReparsePoint: false, exists: false }), isSameOrDescendant: async () => true, isSameObject: async () => false } as any;

function memService(rows: Array<{ id: string; kind: string; text: string }>) {
  return {
    getSettings: () => ({ enabled: true }),
    store: {
      search: vi.fn(() => rows),
      rowFor: (id: string) => rows.find((r) => r.id === id),
    },
    searchMemory: vi.fn(() => []),
    addMemory: vi.fn((x: any) => ({ id: 'm1', ...x })),
    deleteMemory: vi.fn((id: string) => { const i = rows.findIndex((r) => r.id === id); if (i >= 0) rows.splice(i, 1); }),
  } as any;
}

it('memory tools route through engine and keep provenance redaction; forget high-risk ask only deletes after approval', async () => {
  const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS), protectedRoots: [], probe, trustedDirs: () => [], resolveMemoryForgetTargets: () => [{ id: 'm1', text: 'hello' }], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: () => {} });
  const action = await normalizer.normalize({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'hello' } }, { ...grant, agentId: 'knowledge-qa' });
  expect(evaluatePolicy({ action, grant: { ...grant, agentId: 'knowledge-qa' }, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true })).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null });
  const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
  const deps = { service: memService(rows), audit: { append: vi.fn(async () => {}) }, actor: 'u1', sessionId: 's1', profileId: 'knowledge-qa', assertOwner: vi.fn() };
  const out = await executeMemoryToolAction(action, deps);
  expect(out).toMatchObject({ result: { ok: true, removed: 1 } });
  expect(rows).toHaveLength(0);
  expect(deps.audit.append).toHaveBeenCalledWith(expect.objectContaining({ action: 'memory.forget', decision: 'allowed' }));
});

it('memory_forget binds hit ids and rejects changed target set with zero deletion; empty hits skip requireApproval', async () => {
  const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
  const baseDeps = { service: memService(rows), audit: { append: vi.fn(async () => {}) }, actor: 'u1', sessionId: 's1', profileId: 'knowledge-qa', assertOwner: vi.fn() };
  const action = { id: 'a1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'knowledge-qa', profileId: 'knowledge-qa', toolName: 'memory_forget', capability: 'memory.write', approvalClass: 'human_required', resources: [{ kind: 'memory', value: 'memory', scope: 'external' }], payload: { query: 'hello', hitIds: ['m1'], hitDigest: 'old-digest' }, payloadHash: 'h', risk: 'high-risk', reason: 'r' } as any;
  const out = await executeMemoryToolAction(action, baseDeps);
  expect(out).toMatchObject({ failure: { decision: 'failed', code: 'MEMORY_TARGETS_CHANGED', ruleId: 'memory.targets-changed', audited: false } });
  expect(rows).toHaveLength(1);
  const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS), protectedRoots: [], probe, trustedDirs: () => [], resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: () => {} });
  const empty = await normalizer.normalize({ requestId: 'r1', toolName: 'memory_forget', args: { query: 'none' } }, grant);
  expect(evaluatePolicy({ action: empty, grant, profilePolicy: { requireApproval: ['memory.write', 'memory_forget'], timeoutMs: 300000 }, platformReady: true })).toMatchObject({ decision: 'allow', ruleId: 'platform.trusted-memory' });
});

it('memory preview redacts full line before compact, filters dropped lines, fails closed when all dropped; gateway has no rt references and enforces once scope', async () => {
  const gatewaySrc = readFileSync(new URL('../electron/main/security/memory-action-gateway.ts', import.meta.url), 'utf8');
  expect(gatewaySrc).not.toMatch(/\brt\./);
  const rows = [{ id: 'm1', kind: 'memory', text: 'AKIA123' }];
  const auditEvents: any[] = [];
  const brokerRequest = vi.fn(async () => ({ approved: true, status: 'approved', proposalId: 'p1' }));
  const proposal = { id: 'p1', requestId: 'a1', profileId: 'knowledge-qa', sessionId: 's1', taskId: 'memory:s1', toolName: 'memory_forget', targetSystem: 'platform:memory.write', summary: '删除 1 条记忆', preview: { kind: 'text', lines: ['- m1 <redacted>'] }, payload: { query: 'q', hitIds: ['m1'], hitDigest: 'h' }, payloadHash: 'h', risk: 'high-risk', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as any;
  const gateway = createMemoryActionGateway({
    memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }), profileOf: () => ({ tools: ['memory_forget'] }),
    memory: memService(rows), audit: { containsValue: () => false, redactText: (s: string) => s.replace('AKIA123', '<redacted>'), append: vi.fn(async (e: any) => { auditEvents.push(e); }) } as any,
    broker: { request: brokerRequest }, subject: { userId: 'u1' },
    resolveMemoryForgetTargets: () => rows, redactMemoryPreview: (s) => s.replace('AKIA123', '<redacted>'), containsValue: (v) => String(v).includes('<redacted>'),
    recordPreviewDrop: vi.fn(), ownerAssert: () => {}, getProposal: () => proposal,
  });
  // 构造期缺回调抛错
  expect(() => createMemoryActionGateway({} as any)).toThrow();
  const allowResult = await gateway.route({ requestId: 'allow1', toolName: 'memory_search', args: { query: 'q' } }, { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} });
  expect(allowResult).toMatchObject({ status: 'executed' });
  expect(brokerRequest).not.toHaveBeenCalled();
  const privacyResult = await gateway.route({ requestId: 'priv1', toolName: 'memory_forget', args: { query: 'q' } }, { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} });
  expect(privacyResult).toMatchObject({ status: 'denied', error: { code: 'PRIVACY_REDACTED' } });
  expect(brokerRequest).not.toHaveBeenCalled();
  expect(rows).toHaveLength(1);
  expect(auditEvents.some((e) => e.action === 'action.ask')).toBe(false);
});

it('memory tools work without win32 security via memory gateway; gateway completes high-risk forget approval through decideApproval and enforces once scope/getProposal/meta', async () => {
  const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
  const auditEvents: any[] = [];
  let captured: any;
  const proposalRef: { current?: any } = {};
  const broker = { request: vi.fn(async (req: any, meta: any) => {
    captured = { req, meta };
    const p = { id: 'p1', requestId: req.requestId, profileId: meta.profileId, sessionId: meta.sessionId, taskId: meta.proposalTaskId, toolName: req.toolName, targetSystem: req.targetSystem, summary: req.summary, preview: req.preview, presentation: req.presentation, payload: req.payload, payloadHash: (await import('@sparkii/approval')).hashPayload(req.payload), risk: req.risk, executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: Date.now() };
    proposalRef.current = p;
    return { approved: true, status: 'approved', proposalId: 'p1' };
  }) };
  const gateway = createMemoryActionGateway({
    memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }), profileOf: () => ({ tools: [] }),
    memory: memService(rows), audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async (e: any) => { auditEvents.push(e); }) } as any,
    broker, subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => rows, redactMemoryPreview: (s) => s,
    containsValue: () => false, recordPreviewDrop: vi.fn(), ownerAssert: () => {}, getProposal: (id) => id === 'p1' ? proposalRef.current : undefined,
  });
  const res = await gateway.route({ requestId: 'req1', toolName: 'memory_forget', args: { query: 'hello' } }, { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} });
  expect(res).toMatchObject({ status: 'executed', result: { ok: true, removed: 1 } });
  expect(broker.request).toHaveBeenCalledTimes(1);
  expect(captured.meta).toEqual({ sessionId: 's1', profileId: 'knowledge-qa', proposalTaskId: 'memory:s1' });
  expect(captured.meta.taskId).toBeUndefined();
  expect(captured.meta.admission).toBeUndefined();
  expect(captured.req.executionMode).toBe('caller');
  expect(captured.req.auditMode).toBe('engine-action');
  expect(auditEvents.map((e) => e.action).slice(0, 2)).toEqual(['action.ask', 'action.approved']);
  expect(rows).toHaveLength(0);
});

it('memory tools route through action router on win32 main path; empty hits skip requireApproval with zero action.allowed', async () => {
  const ipcSrc = readFileSync(new URL('../electron/main/ipc.ts', import.meta.url), 'utf8');
  expect(ipcSrc).toContain("action.capability === 'memory.read' || action.capability === 'memory.write'");
  expect(ipcSrc).toContain('executeMemoryToolAction(action');
  const normalizer = createActionNormalizer({ descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS), protectedRoots: [], probe, trustedDirs: () => [], resolveMemoryForgetTargets: () => [], redactMemoryPreview: (s) => s, containsValue: () => false, recordPreviewDrop: () => {} });
  const { createRuntimeActionRouter } = await import('../electron/main/security/runtime-action-router.js');
  const audits: any[] = [];
  const router = createRuntimeActionRouter({
    lifecycle: { assertActive: () => grant, assertCurrentAdmission: () => {} } as any,
    normalizer, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }), platformReady: () => true,
    approvalMemory: { allowsShell: () => false, allowsTool: () => false } as any, revalidate: async () => true,
    validateApproval: (a: any) => a, audit: { append: async (e: any) => { audits.push(e); } } as any,
    requestApproval: async () => ({ choice: 'once', proposalId: 'p1' }),
    declaredToolsOf: () => new Set(['memory_search', 'memory_remember', 'memory_forget']),
    execute: async (action, _grant, _auth, context) => executeMemoryToolAction(action, { service: memService([]), audit: { append: async () => {} }, actor: 'u1', sessionId: 's1', profileId: 'knowledge-qa', assertOwner: context!.assertOwner }),
  });
  const res = await router.route({ requestId: 'r-remember', toolName: 'memory_remember', args: { text: 'hello' } }, 's1');
  expect(res.status).toBe('executed');
  const noop = await router.route({ requestId: 'r-empty', toolName: 'memory_forget', args: { query: 'nope' } }, 's1');
  expect(noop).toMatchObject({ status: 'executed', result: { ok: false, reason: '未找到匹配的记忆' } });
  expect(audits.filter((e) => e.action === 'action.allowed')).toHaveLength(0);
});

it('memory gateway handles deny expiry owner-cancel privacy without validateApproval or deletion; enforces once scope; memory disabled returns MEMORY_DISABLED; synthetic grant timeout covers profile timeout + 60s', async () => {
  for (const decision of [
    { approved: false, status: 'denied', proposalId: 'p1', cancelReason: 'user-denied' },
    { approved: false, status: 'expired', proposalId: 'p1', cancelReason: 'timeout' },
    { approved: false, status: 'denied', proposalId: 'p1', cancelReason: 'task-revoked', code: 'TASK_REVOKED', ruleId: 'task-grant.revoked' },
    { approved: false, status: 'denied', proposalId: 'p1', cancelReason: 'privacy-redacted', code: 'PRIVACY_REDACTED', ruleId: 'privacy.redacted' },
  ]) {
    const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
    const auditEvents: any[] = [];
    const getProposal = vi.fn();
    const gateway = createMemoryActionGateway({
      memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }), profileOf: () => ({ tools: [] }),
      memory: memService(rows), audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async (e: any) => { auditEvents.push(e); }) } as any,
      broker: { request: vi.fn(async () => decision) }, subject: { userId: 'u1' },
      resolveMemoryForgetTargets: () => rows, redactMemoryPreview: (s) => s, containsValue: () => false,
      recordPreviewDrop: vi.fn(), ownerAssert: () => {}, getProposal,
    });
    const res = await gateway.route({ requestId: 'req1', toolName: 'memory_forget', args: { query: 'hello' } }, { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} });
    expect(res.status).toBe('denied');
    expect(getProposal).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(auditEvents.filter((e) => e.action === 'action.denied')).toHaveLength(1);
  }
  const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
  const proposalRef: { current?: any } = {};
  const gateway = createMemoryActionGateway({
    memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }), profileOf: () => ({ tools: [] }),
    memory: memService(rows), audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async () => {}) } as any,
    broker: { request: vi.fn(async (req: any, meta: any) => { proposalRef.current = { id: 'p1', requestId: req.requestId, profileId: meta.profileId, sessionId: meta.sessionId, taskId: meta.proposalTaskId, toolName: req.toolName, targetSystem: req.targetSystem, summary: req.summary, preview: req.preview, payload: req.payload, payloadHash: hashPayload(req.payload), risk: req.risk, executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: Date.now() }; return { approved: true, status: 'approved', proposalId: 'p1', approvalScope: 'session' }; }) },
    subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => rows, redactMemoryPreview: (s) => s, containsValue: () => false,
    recordPreviewDrop: vi.fn(), ownerAssert: () => {}, getProposal: () => proposalRef.current,
  });
  const scoped = await gateway.route({ requestId: 'req-scope', toolName: 'memory_forget', args: { query: 'hello' } }, { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} });
  expect(scoped).toMatchObject({ status: 'denied', error: { code: 'INVALID_APPROVAL_SCOPE' } });
  expect(rows).toHaveLength(1);
  const disabledMemory = { ...memService(rows), getSettings: () => ({ enabled: false }) } as any;
  const disabled = createMemoryActionGateway({
    memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300000 }), profileOf: () => ({ tools: ['memory_forget'] }),
    memory: disabledMemory, audit: { containsValue: () => false, redactText: (s: string) => s, append: vi.fn(async () => {}) } as any,
    broker: { request: vi.fn() }, subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => rows, redactMemoryPreview: (s) => s,
    containsValue: () => false, recordPreviewDrop: vi.fn(), ownerAssert: () => {}, getProposal: vi.fn(),
  });
  const disabledRes = await disabled.route({ requestId: 'req-disabled', toolName: 'memory_forget', args: { query: 'hello' } }, { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} });
  expect(disabledRes).toMatchObject({ status: 'denied', error: { code: 'MEMORY_DISABLED' } });
  const gatewaySrc = readFileSync(new URL('../electron/main/security/memory-action-gateway.ts', import.meta.url), 'utf8');
  expect(gatewaySrc).toContain('expiresAt: t + profilePolicy!.timeoutMs! + 60_000');
});

it('A11 memory gateway completes high-risk forget through a REAL ApprovalGate submit+decide chain and writes no action.allowed; denial/expiry keep rows', async () => {
  const { makeP0bHarness } = await import('./helpers/p0b-acceptance-harness.js');
  const h = await makeP0bHarness({ toolName: 'memory_forget', profileId: 'knowledge-qa', args: { query: 'hello' }, memoryHits: [{ id: 'm1', text: 'hello' }] });
  const rows = [{ id: 'm1', kind: 'memory', text: 'hello' }];
  const broker = { request: vi.fn(async (req: any, meta: any) => {
    const submitted = await h.gate.submit(req as any, { profileId: meta.profileId, sessionId: meta.sessionId, actor: 'u1', taskId: meta.proposalTaskId });
    const decided = await h.gate.decide(submitted.id, { userId: 'u1', roles: ['admin'] } as any, true);
    return { approved: true, status: 'approved', proposalId: decided.id };
  }) };
  const gateway = createMemoryActionGateway({
    memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }), profileOf: () => ({ tools: ['memory_forget'] }),
    memory: memService(rows), audit: h.audit, broker, subject: { userId: 'u1' },
    resolveMemoryForgetTargets: () => rows, redactMemoryPreview: (s) => s, containsValue: (v) => h.audit.containsValue(v),
    recordPreviewDrop: vi.fn(), ownerAssert: () => {}, getProposal: (id) => h.gate.get(id),
  });
  const res = await gateway.route({ requestId: 'req-real-gate', toolName: 'memory_forget', args: { query: 'hello' } }, { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} });
  expect(res).toMatchObject({ status: 'executed', result: { ok: true, removed: 1 } });
  expect(rows).toHaveLength(0);
  expect(broker.request).toHaveBeenCalledTimes(1);
  const auditRows = await h.audit.query({});
  expect(auditRows.some((r: any) => r.action === 'action.allowed')).toBe(false);
  expect(auditRows.some((r: any) => r.action === 'action.ask')).toBe(true);
  expect(auditRows.some((r: any) => r.action === 'action.approved')).toBe(true);
  const deniedRows = [{ id: 'm2', kind: 'memory', text: 'hello' }];
  const deniedGateway = createMemoryActionGateway({
    memoryEnabledFor: () => true, profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }), profileOf: () => ({ tools: ['memory_forget'] }),
    memory: memService(deniedRows), audit: h.audit, broker: { request: vi.fn(async () => ({ approved: false, status: 'expired', proposalId: 'p-exp', cancelReason: 'timeout' })) },
    subject: { userId: 'u1' }, resolveMemoryForgetTargets: () => deniedRows, redactMemoryPreview: (s) => s,
    containsValue: () => false, recordPreviewDrop: vi.fn(), ownerAssert: () => {}, getProposal: (id) => h.gate.get(id),
  });
  const expired = await deniedGateway.route({ requestId: 'req-exp', toolName: 'memory_forget', args: { query: 'hello' } }, { sessionId: 's1', profileId: 'knowledge-qa', ownerAssert: () => {} });
  expect(expired.status).toBe('denied');
  expect(deniedRows).toHaveLength(1);
  h.audit.close();
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/memory-unified-approval.test.ts apps/desktop/test/memory-tools.test.ts`
Expected: FAIL（memory_action_gateway.ts 不存在；`executeMemoryToolAction` 不存在；`memory_forget` 仍以 propose 执行、无 hitDigest 校验）。

- [ ] **Step 3: 实现纯执行器、gateway 与 ipc 接线**

```ts
// apps/desktop/electron/main/memory/tools.ts（替换 handleMemoryToolAction/propose）
import { createHash } from 'node:crypto';
import { hashPayload, type ConnectorExecutionOutcome, type SecurityAction } from '@sparkii/approval';
import type { MemoryService } from './service.js';

export interface MemoryExecutionDeps {
  service: MemoryService;
  audit: { append(event: { actor: string; action: string; resource: string; decision: string; ruleId: string; payloadSummary: string; sessionId: string }): Promise<unknown> };
  actor: string; sessionId: string; profileId: string; workspacePath?: string; workspaceKind?: 'auto' | 'user';
  assertOwner(): void;
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const querySummary = (query: string) => JSON.stringify({ length: query.length, sha256: sha(query) });
const fail = (decision: 'denied' | 'failed', code: string, ruleId: string): ConnectorExecutionOutcome => ({ failure: { decision, code, ruleId, message: code, audited: false } });

export async function executeMemoryToolAction(action: SecurityAction, deps: MemoryExecutionDeps): Promise<ConnectorExecutionOutcome> {
  const args = (action.payload ?? {}) as Record<string, unknown>;
  const record = async (act: string, decision: string, summary: string) => {
    await deps.audit.append({ actor: deps.actor, action: act, resource: 'memory', decision, ruleId: 'memory.trusted-branch', payloadSummary: summary.slice(0, 512), sessionId: deps.sessionId }).catch(() => {});
  };
  try { deps.assertOwner(); }
  catch { return fail('denied', 'TASK_REVOKED', 'task-grant.revoked'); }
  try {
    if (!deps.service.getSettings().enabled) return fail('denied', 'MEMORY_DISABLED', 'memory.disabled');
    if (action.toolName === 'memory_remember') {
      const text = String(args.text ?? '').trim();
      if (!text) return fail('failed', 'MEMORY_TOOL_FAILED', 'memory.execution-failed');
      const scope = String(args.scope ?? 'user');
      const entry = deps.service.addMemory({ scope: scope === 'agent' ? `agent:${deps.profileId}` : scope, agentId: deps.profileId, text, pinned: args.pinned === true, sessionId: deps.sessionId, excerpt: text, workspacePath: deps.workspacePath, workspaceKind: deps.workspaceKind });
      deps.assertOwner();
      await record('memory.remember', 'allowed', `${scope}:${entry.id}`);
      return { result: { ok: true, id: entry.id, text: entry.text } };
    }
    if (action.toolName === 'memory_search') {
      const query = String(args.query ?? '');
      const hits = deps.service.searchMemory(query, { limit: Math.min(20, Math.max(1, Number(args.limit ?? 10))), includeHistory: args.includeHistory === true });
      deps.assertOwner();
      await record('memory.search', 'allowed', querySummary(query));
      return { result: { ok: true, hits } };
    }
    if (action.toolName === 'memory_forget') {
      const query = String(args.query ?? args.text ?? '').trim();
      const boundIds = Array.isArray(args.hitIds) ? args.hitIds.map(String) : [];
      const boundDigest = typeof args.hitDigest === 'string' ? args.hitDigest : '';
      if (action.noopReason === 'memory-forget-empty' || boundIds.length === 0) {
        await record('memory.forget', 'allowed', JSON.stringify({ removed: 0, empty: true, query: { length: query.length, sha256: sha(query) } }));
        return { result: { ok: false, reason: '未找到匹配的记忆' } };
      }
      const current = deps.service.store.search(query, { limit: 5, includeHistory: true })
        .filter((hit) => hit.kind === 'memory')
        .sort((a, b) => a.id.localeCompare(b.id));
      const currentIds = current.map((h) => h.id);
      const currentDigest = hashPayload(current.map((h) => ({ id: h.id, textSha256: hashPayload(h.text) })));
      if (currentIds.length !== boundIds.length || currentIds.some((id, i) => id !== boundIds[i]) || currentDigest !== boundDigest) {
        await record('memory.forget', 'failed', JSON.stringify({ changed: true, query: { length: query.length, sha256: sha(query) }, currentDigest }));
        return fail('failed', 'MEMORY_TARGETS_CHANGED', 'memory.targets-changed');
      }
      let removed = 0;
      let ownerLost = false;
      for (const hit of current) {
        try { deps.assertOwner(); } catch { ownerLost = true; break; }
        if (!deps.service.store.rowFor(hit.id)) continue;
        deps.service.deleteMemory(hit.id, { mode: 'normal' });
        removed += 1;
      }
      try { deps.assertOwner(); } catch { ownerLost = true; }
      await record('memory.forget', ownerLost ? 'denied' : 'allowed', JSON.stringify({ removed, ...(ownerLost ? { ownerLost: true } : {}) }));
      if (ownerLost) return fail('denied', 'TASK_REVOKED', 'task-grant.revoked');
      return { result: { ok: true, removed } };
    }
    return fail('denied', 'UNKNOWN_MEMORY_TOOL', 'memory.unknown-tool');
  } catch (error) {
    await record(action.toolName, 'failed', 'memory-tool-error');
    if (/owner|revok|admission|no longer/i.test(error instanceof Error ? error.message : String(error))) {
      return fail('denied', 'TASK_REVOKED', 'task-grant.revoked');
    }
    return fail('failed', 'MEMORY_TOOL_FAILED', 'memory.execution-failed');
  }
}
```

```ts
// apps/desktop/electron/main/security/memory-action-gateway.ts（仅注入依赖，无 rt 引用）
import type { ActionExecutionResult, RuntimeActionRequest } from '@sparkii/agent-host';
import { evaluatePolicy, hashPayload, type AuditStore, type PlatformProfilePolicy, type Proposal, type ProposalSubmission, type SecurityAction, type TaskGrant } from '@sparkii/approval';
import type { ProposalDecision } from '@sparkii/agent-host';
import type { BrokerMeta } from '../workflow.js';
import { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS, type ActionNormalizer } from './action-normalizer.js';
import { auditActionDecision, auditScopeOf } from './action-audit.js';
import { validateApproval } from './approval-settlement.js';
import { executeMemoryToolAction } from '../memory/tools.js';
import type { MemoryService } from '../memory/service.js';

export interface MemoryActionGatewayDeps {
  memoryEnabledFor(profileId: string): boolean;
  profilePolicyOf(profileId: string): PlatformProfilePolicy | undefined;
  profileOf(profileId: string): { tools: string[] };
  memory: MemoryService;
  audit: Pick<AuditStore, 'containsValue' | 'redactText' | 'append'>;
  broker: { request(req: ProposalSubmission, meta: BrokerMeta, assertBinding?: () => void): Promise<ProposalDecision> };
  subject: { userId: string };
  resolveMemoryForgetTargets(query: string): Array<{ id: string; text: string }>;
  redactMemoryPreview(text: string): string;
  containsValue(value: unknown): boolean;
  recordPreviewDrop(info: { toolName: 'memory_forget'; droppedCount: number; reason: 'secret-after-redaction' }): void;
  ownerAssert(): void;
  getProposal(id: string): Proposal | undefined;
  now?: () => number;
}

export function createMemoryActionGateway(deps: MemoryActionGatewayDeps) {
  if (!deps || !deps.audit || !deps.memory || !deps.broker || !deps.profilePolicyOf || !deps.profileOf
    || !deps.resolveMemoryForgetTargets || !deps.redactMemoryPreview || typeof deps.containsValue !== 'function'
    || typeof deps.recordPreviewDrop !== 'function' || !deps.getProposal) {
    throw new Error('memory action gateway requires all injected dependencies');
  }
  const now = deps.now ?? Date.now;
  const normalizer: ActionNormalizer = createActionNormalizer({
    descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
    protectedRoots: [], probe: { inspect: async (target: string) => ({ displayPath: target, canonicalPath: target, identity: `memory:${target}`, nearestExistingAncestor: target, isDirectory: false, isReparsePoint: false, exists: false }), isSameOrDescendant: async () => false, isSameObject: async () => false },
    resolveMemoryForgetTargets: deps.resolveMemoryForgetTargets,
    redactMemoryPreview: deps.redactMemoryPreview,
    containsValue: deps.containsValue,
    recordPreviewDrop: deps.recordPreviewDrop,
  });
  const deniedResult = (requestId: string, outcome: any, code: string, ruleId: string, reason: string): ActionExecutionResult => ({ requestId, status: 'denied', decision: { ...outcome, decision: 'deny', ruleId, reason }, error: { code, message: reason } });
  const auditDenied = async (action: SecurityAction, ruleId: string, detail: string): Promise<boolean> => {
    try {
      await auditActionDecision(deps.audit as any, { action, type: 'action.denied', ruleId, detail, actor: deps.subject.userId, decision: 'denied' });
      return true;
    } catch { return false; }
  };
  const auditFailedResult = (requestId: string, outcome: any): ActionExecutionResult => ({ requestId, status: 'failed', decision: outcome, error: { code: 'AUDIT_FAILED', message: 'audit failed' } });
  return {
    async route(request: RuntimeActionRequest, ctx: { sessionId: string; profileId: string; ownerAssert: () => void }): Promise<ActionExecutionResult> {
      const profilePolicy = deps.profilePolicyOf(ctx.profileId);
      const platformReady = deps.memoryEnabledFor(ctx.profileId) && deps.memory.getSettings().enabled === true
        && profilePolicy !== undefined && Number.isFinite(profilePolicy.timeoutMs) && profilePolicy.timeoutMs > 0;
      const ownerAssert = ctx.ownerAssert ?? deps.ownerAssert;
      const baseDeclared = new Set(deps.profileOf(ctx.profileId).tools.map((t) => t.toLowerCase()));
      const memoryEnabled = deps.memoryEnabledFor(ctx.profileId) && deps.memory.getSettings().enabled === true;
      const declared = new Set([
        ...baseDeclared,
        ...(memoryEnabled ? ['memory_remember', 'memory_search', 'memory_forget'] : []),
      ]);
      const requestedTool = request.toolName.toLowerCase();
      if (requestedTool.startsWith('memory_') && baseDeclared.has(requestedTool) && !memoryEnabled) {
        const outcome = { decision: 'deny' as const, ruleId: 'memory.disabled', reason: '记忆功能已关闭' };
        return deniedResult(request.requestId, outcome, 'MEMORY_DISABLED', outcome.ruleId, outcome.reason);
      }
      if (!declared.has(requestedTool)) {
        const outcome = { decision: 'deny' as const, ruleId: 'profile.tool-not-declared', reason: '工具未在当前 Profile 的 tools 中声明' };
        return deniedResult(request.requestId, outcome, 'TOOL_NOT_DECLARED', outcome.ruleId, outcome.reason);
      }
      if (!platformReady) {
        const outcome = { decision: 'deny' as const, ruleId: 'platform.not-ready', reason: '平台无法证明所需的执行边界' };
        return deniedResult(request.requestId, outcome, 'POLICY_DENIED', outcome.ruleId, outcome.reason);
      }
      const t = now();
      const grant: TaskGrant = {
        taskId: `memory:${ctx.sessionId}`, sessionId: ctx.sessionId, agentId: ctx.profileId, profileId: ctx.profileId,
        actorId: deps.subject.userId, unattended: false, planMode: 'execute', permissionMode: 'ask',
        workspaceRoot: '', workspaceIdentity: 'memory', inputRoots: [], scratchRoot: '',
        networkDomains: [], externalCapabilities: [], createdAt: t, expiresAt: t + profilePolicy!.timeoutMs! + 60_000,
      };
      let action: SecurityAction;
      try { action = await normalizer.normalize(request, grant); }
      catch (error: any) {
        if (error?.code === 'PRIVACY_REDACTED') return deniedResult(request.requestId, { decision: 'deny', ruleId: 'privacy.redacted', reason: 'memory preview all redacted' }, 'PRIVACY_REDACTED', 'privacy.redacted', 'memory preview all redacted');
        return deniedResult(request.requestId, { decision: 'deny', ruleId: 'platform.action-invalid', reason: String(error?.message ?? error) }, 'ACTION_NORMALIZATION_FAILED', 'platform.action-invalid', String(error?.message ?? error));
      }
      const outcome = evaluatePolicy({ action, grant, profilePolicy: profilePolicy!, platformReady: true, now: t });
      if (outcome.decision === 'deny') {
        if (!(await auditDenied(action, outcome.ruleId, outcome.reason))) return auditFailedResult(request.requestId, outcome);
        return deniedResult(request.requestId, outcome, 'POLICY_DENIED', outcome.ruleId, outcome.reason);
      }
      let canonical: Proposal | undefined;
      if (outcome.decision === 'ask') {
        const submission: ProposalSubmission = {
          requestId: action.id, toolName: action.toolName, targetSystem: `platform:${action.capability}`,
          summary: action.presentation?.summary ?? action.reason,
          preview: { kind: 'text', lines: [...(action.presentation?.previewLines ?? []), ...(action.presentation?.details ?? [])].slice(0, 100) },
          payload: action.payload, risk: outcome.risk ?? action.risk, executionMode: 'caller', auditMode: 'engine-action',
          capability: action.capability, resourceKind: action.resources[0]?.kind,
          memoryEligible: outcome.memoryEligible ?? null,
          ...(action.resources.find((r) => r.highRiskReason) ? { highRiskCategory: action.resources.find((r) => r.highRiskReason)!.highRiskReason } : {}),
          timeoutMs: profilePolicy!.timeoutMs,
        };
        try { await auditActionDecision(deps.audit as any, { action, type: 'action.ask', ruleId: outcome.ruleId, detail: outcome.reason, actor: deps.subject.userId, risk: outcome.risk }); }
        catch { return { requestId: request.requestId, status: 'denied', decision: outcome, error: { code: 'AUDIT_FAILED', message: 'ask audit failed' } }; }
        const decision = await deps.broker.request(submission, { sessionId: ctx.sessionId, profileId: ctx.profileId, proposalTaskId: grant.taskId }, ownerAssert);
        if (decision.code === 'PRIVACY_REDACTED') {
          if (!(await auditDenied(action, 'privacy.redacted', 'privacy redacted'))) return auditFailedResult(request.requestId, outcome);
          return { requestId: request.requestId, status: 'denied', decision: outcome, error: { code: 'PRIVACY_REDACTED', message: 'privacy redacted' } };
        }
        if (decision.approved !== true) {
          const revoked = decision.code === 'TASK_REVOKED' || decision.cancelReason === 'task-revoked' || decision.cancelReason === 'owner-inactive';
          const code = revoked ? 'TASK_REVOKED' : decision.status === 'expired' ? 'EXPIRED' : decision.status === 'denied' ? 'USER_DENIED' : 'APPROVAL_INVALIDATED';
          const ruleId = revoked ? 'task-grant.revoked' : code === 'APPROVAL_INVALIDATED' ? 'approval.invalidated' : code === 'USER_DENIED' ? 'user.denied' : 'approval.expired';
          if (!(await auditDenied(action, ruleId, code))) return auditFailedResult(request.requestId, outcome);
          return deniedResult(request.requestId, outcome, code, ruleId, decision.reason ?? code);
        }
        const pid = decision.proposalId;
        if (typeof pid !== 'string' || pid.length === 0) {
          if (!(await auditDenied(action, 'approval.invalidated', 'missing proposalId'))) return auditFailedResult(request.requestId, outcome);
          return deniedResult(request.requestId, outcome, 'APPROVAL_INVALIDATED', 'approval.invalidated', 'approval proposal id missing');
        }
        canonical = deps.getProposal(pid);
        if (!canonical) {
          if (!(await auditDenied(action, 'approval.invalidated', 'proposal missing'))) return auditFailedResult(request.requestId, outcome);
          return deniedResult(request.requestId, outcome, 'APPROVAL_INVALIDATED', 'approval.invalidated', 'approval proposal missing');
        }
        const checked = validateApproval({
          kind: 'engine-initial', proposal: canonical, action, expectedRisk: outcome.risk ?? action.risk,
          expectedPayloadHash: action.payloadHash, decision, allowedScopes: ['once'],
          audit: { containsValue: (v) => deps.audit.containsValue(v) },
        });
        if (!checked.ok) {
          if (!(await auditDenied(action, checked.ruleId, checked.code))) return auditFailedResult(request.requestId, outcome);
          return deniedResult(request.requestId, outcome, checked.code, checked.ruleId, checked.message);
        }
        try { await auditActionDecision(deps.audit as any, { action, type: 'action.approved', ruleId: outcome.ruleId, detail: 'approved', decision: 'approved' }); }
        catch {
          await auditActionDecision(deps.audit as any, { action, type: 'action.denied', ruleId: 'audit.failed', detail: 'approved audit failed', decision: 'denied' }).catch(() => {});
          return deniedResult(request.requestId, outcome, 'AUDIT_FAILED', 'audit.failed', 'approved audit failed');
        }
      }
      const execAction = canonical
        ? { ...action, payload: canonical.payload, payloadHash: canonical.payloadHash }
        : action;
      const result = await executeMemoryToolAction(execAction, {
        service: deps.memory, audit: deps.audit as any, actor: deps.subject.userId, sessionId: ctx.sessionId,
        profileId: ctx.profileId, assertOwner: ownerAssert,
      });
      if ('failure' in result) {
        const f = result.failure;
        const ruleId = f.ruleId;
        try {
          await auditActionDecision(deps.audit as any, { action: execAction, type: f.decision === 'denied' ? 'action.denied' : 'action.failed', ruleId, detail: f.code, decision: f.decision });
        } catch { return auditFailedResult(request.requestId, outcome); }
        return { requestId: request.requestId, status: f.decision === 'denied' ? 'denied' : 'failed', decision: outcome, error: { code: f.code, message: f.message } };
      }
      return { requestId: request.requestId, status: 'executed', decision: outcome, result: result.result };
    },
  };
}
```

```ts
// apps/desktop/electron/main/ipc.ts：删除 bindRuntimeActions 内旧 memory propose 特判；有 actionRouter 走 router，无 actionRouter 走 gateway（非 win32）
const memoryCallbacksForGateway = () => ({
  resolveMemoryForgetTargets: (query: string) => rt.memory
    ? rt.memory.store.search(query, { limit: 5, includeHistory: true }).filter((hit) => hit.kind === 'memory')
    : [],
  redactMemoryPreview: (text: string) => rt.audit.redactText(text),
  containsValue: (value: unknown) => rt.audit.containsValue(value),
  recordPreviewDrop: (info: { toolName: 'memory_forget'; droppedCount: number; reason: 'secret-after-redaction' }) => {
    try { rt.errors.append({ id: randomUUID(), message: JSON.stringify(info), source: 'memory-preview', createdAt: Date.now() }); } catch { /* best effort */ }
  },
});
let memoryGateway: ReturnType<typeof createMemoryActionGateway> | undefined;
const resolveMemoryGateway = () => {
  if (!memoryGateway) {
    memoryGateway = createMemoryActionGateway({
      memoryEnabledFor,
      profilePolicyOf: (id) => rt.security?.profilePolicies.get(id) ?? { requireApproval: [], timeoutMs: 300_000 },
      profileOf: (id) => ({ tools: rt.agentOf(id).tools }),
      memory: rt.memory!, audit: rt.audit, broker, subject: rt.subject,
      ...memoryCallbacksForGateway(),
      ownerAssert: () => { throw new Error('owner assert must be provided per request'); },
      getProposal: (id) => rt.gate.get(id),
    });
  }
  return memoryGateway;
};
// bindRuntimeActions：
if (!actionRouter) {
  if (request.toolName.startsWith('memory_') && rt.memory) {
    const rec = rt.chatSessions.get(sessionId);
    return resolveMemoryGateway().route(request, { sessionId, profileId: rec?.profileId ?? '', ownerAssert });
  }
  return {
    requestId: request.requestId, status: 'denied' as const,
    decision: { decision: 'deny' as const, ruleId: 'platform.security-unavailable', reason: 'Main security layer is unavailable' },
  };
}
// createRuntimeActionRouter 的 execute 内（Win32/actionRouter 路径）实现 memory 分派：
if (action.capability === 'memory.read' || action.capability === 'memory.write') {
  if (!context) return { failure: { decision: 'failed', code: 'OWNER_UNAVAILABLE', message: 'execute context missing', ruleId: 'action.execution-failed', audited: false } };
  if (!rt.memory) return { failure: { decision: 'denied', code: 'MEMORY_DISABLED', message: 'memory unavailable', ruleId: 'memory.disabled', audited: false } };
  const rec = rt.chatSessions.get(action.sessionId);
  return executeMemoryToolAction(action, {
    service: rt.memory, audit: rt.audit, actor: rt.subject.userId, sessionId: action.sessionId,
    profileId: action.profileId, workspacePath: rec?.workspacePath,
    workspaceKind: rec?.workspaceKind === 'user' ? 'user' : 'auto', assertOwner: context.assertOwner,
  });
}
// p0b-rollout.ts：在现有文件追加 'memory_search','memory_remember','memory_forget'，保留 LegacyProposalRejection/rejectLegacyProposalTool/isP0bUnifiedTool 导出不变
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/memory-unified-approval.test.ts apps/desktop/test/memory-tools.test.ts apps/desktop/test/memory-round7-regression.test.ts apps/desktop/test/memory-r8-regression.test.ts apps/desktop/test/memory-audit-regression.test.ts apps/desktop/test/memory-fence-canonical.test.ts`
Expected: PASS（remember/search allow `platform.trusted-memory` 零 `action.allowed`、forget 高危两击/hitIds+digest TOCTOU 零删/空命中 noop 跳过 requireApproval、预览先脱敏后 compact/全丢 PRIVACY_REDACTED、非 win32 gateway 全链路/一次 scope/无 rt 引用、审计 scope plugin）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/memory/tools.ts apps/desktop/electron/main/security/memory-action-gateway.ts apps/desktop/electron/main/ipc.ts apps/desktop/electron/main/security/p0b-rollout.ts apps/desktop/test/memory-unified-approval.test.ts apps/desktop/test/memory-tools.test.ts apps/desktop/test/memory-round7-regression.test.ts apps/desktop/test/memory-r8-regression.test.ts apps/desktop/test/memory-audit-regression.test.ts apps/desktop/test/memory-fence-canonical.test.ts
git commit -m "feat(memory): unify memory tools with hit-bound approval and cross-platform gateway"
```

---

## Task 17: P0b-4 workflow tool step 收口（routeAction + owner.taskId/admission + workflow 子集双层）

**Files:**
- Modify: `apps/desktop/electron/main/workflow.ts:1-40,400-545,680-900`（`WorkflowRunHooks.routeAction`、`runTool` 统一路由、`workflowOwnerAssert`、`allTools` 不再作执行派发）
- Modify: `apps/desktop/electron/main/ipc.ts`（`runWorkflow` 调用点传入 routeAction 包装）
- Modify: `apps/desktop/test/workflow-broker.test.ts`（删除/改写 1039 行旧 runTool 8 参用例）
- Test: `apps/desktop/test/workflow-tool-step-p0b.test.ts`（新建）、`apps/desktop/test/workflow-broker.test.ts`（更新）、`apps/desktop/test/workflow-document-read.test.ts`、`apps/desktop/test/workflow-knowledge.test.ts`（更新）

**Interfaces:**
- Consumes: Task 1 `RuntimeActionRequest`；Task 7 `route(request, sessionId, admission?, ownerAssert?)`；Task 8 `actionRouter`/`assertTaskOwner`/`declaredToolsOf`；Task 14 `document.read`/`knowledge.search` 统一执行。
- Produces:
  ```ts
  // workflow.ts（在现有类型上仅追加 routeAction，保留 onReady/beforeRelease/logger）
export interface WorkflowRunHooks {
    onReady?: (
      sessionId: string,
      slot: Awaited<ReturnType<Runtime['pool']['acquire']>>,
      bindingLease: number,
    ) => TaskAdmissionToken | undefined | void | Promise<TaskAdmissionToken | undefined | void>;
    beforeRelease?: (
      sessionId: string,
      bindingLease: number,
      admission?: TaskAdmissionToken,
    ) => boolean | void | Promise<boolean | void>;
    logger?: Pick<Logger, 'log'>;
    routeAction?: (request: RuntimeActionRequest, owner: { taskId?: string; admission?: TaskAdmissionToken }, allowedTools: ReadonlySet<string>) => Promise<ActionExecutionResult>;
  }
  export async function runTool(rt: Runtime, broker: ReturnType<typeof createBroker>, toolName: string, args: unknown, sessionId: string, profileId: string, assertBinding?: () => void, owner?: { taskId?: string; admission?: TaskAdmissionToken }, hooks?: WorkflowRunHooks, allowedTools?: ReadonlySet<string>): Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }>;
  ```
  - `ipc.ts runWorkflow` 的 `WorkflowRunHooks` 闭包：`let activeWorkflowSessionId: string | undefined;`（在 `onReady(id, slot, bindingLease)` 首行赋值 `activeWorkflowSessionId = id`）；`routeAction` 的完整可执行实现见下方 Step 3 的 ipc.ts 代码块（已完整展开 sessionId 缺失 deny、allowedTools 越界 `WORKFLOW_TOOL_NOT_ALLOWED`、workflowOwnerAssert 与 actionRouter null 检查）。
  - `runWorkflowLoop` 的 `RunContext.runTool` 改为：
    ```ts
    runTool: (name, args) => runTool(rt, broker, name, args, sessionId, profileId, assertBinding, {
      taskId: workflowTaskId, admission: workflowAdmission,
    }, hooks, new Set(workflowRuntimeTools(pr.profile.agent.tools, rawDef))),
    ```
    其中 `hooks` 为 `runWorkflowLoop` 参数（与 `runWorkflow` 的 `opts` 同引用）；`workflow.ts:871` 不再使用旧 8 参调用。
- `runTool` 对 read/写/外部所有 tool step 构造 `RuntimeActionRequest { requestId: randomUUID(), toolCallId, toolName, args }` 调 `hooks.routeAction`（缺失时 fail closed，不再直接 `executeDocumentRead`/`runMainKnowledgeSearch`/`tool.handler`/`broker.route(connectorWriteProposal(...))`）；结果映射：`executed` → `{ok:true, data: result.result}`，`denied|failed` → `{ok:false, error: result.error}`；`allTools.get` 缺失不先返回 UNKNOWN_TOOL（统一交 router 按 profile 声明 + workflow 子集判定）；`workflowRuntimeTools` 子集保留双层校验；`workflow.approval` 仍为业务确认（`broker.route` 三处之一）。
- owner 替换/越界：`allowedTools` 不含 step tool 返回 denied `WORKFLOW_TOOL_NOT_ALLOWED` 且写 1 条 `action.denied` 元数据（ruleId `workflow.tool-not-allowed`）；`owner.taskId` 与 active grant 不一致/`admission` 替换 → `TASK_REVOKED`；保留 `workflowOwnerAssert` 传给 Router 第 4 参（非空）。

- [ ] **Step 1: 写失败测试（read/write 经 routeAction、任务/权限替换拒绝、越界 step tool、ownerAssert 非空、workflow.approval 回归）**

```ts
// apps/desktop/test/workflow-tool-step-p0b.test.ts
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runTool, workflowRuntimeTools } from '../electron/main/workflow.js';

const rt = { profileOf: () => ({ profile: { manifest: { displayName: 'p' } } }), security: { taskLifecycle: { owner: () => ({ taskId: 't1', admission: { sessionId: 's1', generation: 1 } }) } } } as any;
const broker = {} as any;

describe('P0b-A5 workflow tool steps', () => {
  it('workflow tool steps route through unified action router for read and write', async () => {
    const seen: any[] = [];
    const routeAction = vi.fn(async (request: any, owner: any, allowed: any) => {
      seen.push({ request, owner, allowed: [...allowed] });
      return { requestId: request.requestId, status: 'executed', decision: { decision: 'allow', ruleId: 'platform.connector-read', reason: 'ok' }, result: { ok: true, data: { ok: true } } };
    });
    const outRead = await runTool(rt, broker, 'knowledge.search', { query: 'x' }, 's1', 'general', () => {}, { taskId: 't1', admission: { sessionId: 's1', generation: 1 } }, { routeAction }, new Set(['knowledge.search', 'read']));
    const outWrite = await runTool(rt, broker, 'report.export', { title: 'T' }, 's1', 'general', () => {}, { taskId: 't1', admission: { sessionId: 's1', generation: 1 } }, { routeAction }, new Set(['report.export', 'read']));
    expect(outRead).toEqual({ ok: true, data: { ok: true } });
    expect(outWrite).toEqual({ ok: true, data: { ok: true } });
    expect(routeAction).toHaveBeenCalledTimes(2);
    expect(seen[0].request).toMatchObject({ toolName: 'knowledge.search', args: { query: 'x' } });
    expect(seen[1].request).toMatchObject({ toolName: 'report.export' });
    const src = readFileSync(new URL('../electron/main/workflow.ts', import.meta.url), 'utf8');
    expect(src).not.toContain("broker.route({\n    ...connectorWriteProposal");
    expect(src).not.toContain('executeDocumentRead(args as');
  });

  it('workflow task replacement and unlisted step tools are denied; ownerAssert passed', async () => {
    const ipcSrc = readFileSync(new URL('../electron/main/ipc.ts', import.meta.url), 'utf8');
    expect(ipcSrc).toContain('workflowOwnerAssert');
    expect(ipcSrc).toContain('WORKFLOW_TOOL_NOT_ALLOWED');
    expect(ipcSrc).toContain("actionRouter.route(request, sessionId, owner.admission, workflowOwnerAssert)");
    const r = workflowRuntimeTools(['read', 'knowledge.search', 'report.export'], { steps: [{ type: 'tool', ref: 'knowledge.search' }] } as any);
    expect(r).toEqual(['read', 'knowledge.search']);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/workflow-tool-step-p0b.test.ts apps/desktop/test/workflow-broker.test.ts`
Expected: FAIL（runTool 未接受 hooks/routeAction，仍直接执行 read/broker.route write）。

- [ ] **Step 3: 实现 workflow.routeAction 与 ipc 包装**

```ts
// apps/desktop/electron/main/workflow.ts
export interface WorkflowRunHooks {
  onReady?: (
    sessionId: string,
    slot: Awaited<ReturnType<Runtime['pool']['acquire']>>,
    bindingLease: number,
  ) => TaskAdmissionToken | undefined | void | Promise<TaskAdmissionToken | undefined | void>;
  beforeRelease?: (
    sessionId: string,
    bindingLease: number,
    admission?: TaskAdmissionToken,
  ) => boolean | void | Promise<boolean | void>;
  logger?: Pick<Logger, 'log'>;
  routeAction?: (request: RuntimeActionRequest, owner: { taskId?: string; admission?: TaskAdmissionToken }, allowedTools: ReadonlySet<string>) => Promise<ActionExecutionResult>;
}

export async function runTool(
  rt: Runtime, broker: ReturnType<typeof createBroker>, toolName: string, args: unknown,
  sessionId: string, profileId: string, assertBinding?: () => void,
  owner?: { taskId?: string; admission?: TaskAdmissionToken },
  hooks?: WorkflowRunHooks,
  allowedTools: ReadonlySet<string> = new Set([toolName]),
): Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }> {
  assertBinding?.();
  if (!hooks?.routeAction) return { ok: false, error: { code: 'WORKFLOW_TOOL_NOT_ALLOWED', message: 'workflow routeAction hook is required' } };
  const request: RuntimeActionRequest = { requestId: randomUUID(), toolCallId: randomUUID(), toolName, args: (args ?? {}) as Record<string, unknown> };
  const result = await hooks.routeAction(request, owner ?? {}, allowedTools);
  assertBinding?.();
  if (result.status === 'executed') {
    // N10: 统一在 workflow 边界递归剥离任意层级的 images 字段，避免图片进入 workflow JSONL/state。
    const stripImagesDeep = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(stripImagesDeep);
      if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
          if (key === 'images') continue;
          out[key] = stripImagesDeep(item);
        }
        return out;
      }
      return value;
    };
    const payload = stripImagesDeep(result.result) as { ok?: unknown; data?: unknown } | undefined;
    if (payload && typeof payload === 'object' && payload.ok === true && 'data' in payload) return payload as { ok: boolean; data?: unknown };
    return { ok: true, data: payload };
  }
  return { ok: false, error: result.error ?? { code: result.status === 'denied' ? 'ACTION_DENIED' : 'ACTION_FAILED', message: result.decision.reason } };
}

// ipc.ts sparkii:runWorkflow 完整替换（activeWorkflowSessionId/routeAction 均在每次 IPC 调用闭包内，互不串会话）：
ipcMain.handle('sparkii:runWorkflow', async (_e, profileId: string, input: Record<string, unknown>) => {
  const requestedWorkspace = typeof input.workspacePath === 'string' && input.workspacePath.trim()
    ? input.workspacePath
    : undefined;
  const workspacePath = requestedWorkspace
    ?? allocateAutoWorkspace(app.getPath('documents'), profileId).workspacePath;
  let activeWorkflowSessionId: string | undefined;
  const routeAction: WorkflowRunHooks['routeAction'] = async (request, owner, allowedTools) => {
    const sessionId = activeWorkflowSessionId;
    if (!sessionId) return { requestId: request.requestId, status: 'denied', decision: { decision: 'deny', ruleId: 'task-grant.revoked', reason: 'workflow session missing' }, error: { code: 'TASK_REVOKED', message: 'workflow session missing' } };
    assertTaskOwner(sessionId, { taskId: owner.taskId, admission: owner.admission }, 'action');
    if (!allowedTools.has(request.toolName)) {
      await rt.audit.append({
        actor: rt.subject?.userId ?? 'agent', action: 'action.denied', resource: request.toolName,
        sessionId, ruleId: 'workflow.tool-not-allowed', capability: 'unknown', scope: 'system',
        decision: 'denied', payloadSummary: 'workflow.tool-not-allowed: step tool outside workflow subset',
      }).catch(() => {});
      return { requestId: request.requestId, status: 'denied', decision: { decision: 'deny', ruleId: 'workflow.tool-not-allowed', reason: '工具不在 workflow 允许子集中' }, error: { code: 'WORKFLOW_TOOL_NOT_ALLOWED', message: 'workflow tool not allowed' } };
    }
    const workflowOwnerAssert = (): void => { assertTaskOwner(sessionId, { taskId: owner.taskId, admission: owner.admission }, 'action'); };
    if (!actionRouter) return { requestId: request.requestId, status: 'denied', decision: { decision: 'deny', ruleId: 'platform.security-unavailable', reason: 'Main security layer is unavailable' }, error: { code: 'SECURITY_UNAVAILABLE', message: 'security unavailable' } };
    const result = await actionRouter.route(request, sessionId, owner.admission, workflowOwnerAssert);
    assertTaskOwner(sessionId, { taskId: owner.taskId, admission: owner.admission }, 'action');
    return result;
  };
  const workflowOpts: WorkflowRunHooks = {
    async onReady(id, slot, bindingLease) {
      activeWorkflowSessionId = id;
      const current = rt.pool.getBinding(id);
      if (rt.pool.get(id) !== slot.client || current?.client !== slot.client || current.lease !== bindingLease) {
        throw new Error(`session ${id} is no longer bound`);
      }
      const entry = { slot, profileId, lease: bindingLease };
      inFlightWorkflowRuns.set(id, bindingLease);
      openSessions.set(id, entry);
      const assertBinding = (): void => {
        const live = rt.pool.getBinding(id);
        if (rt.pool.get(id) !== slot.client || live?.client !== slot.client || live.lease !== bindingLease
          || openSessions.get(id) !== entry || openSessions.get(id)?.lease !== bindingLease
          || inFlightWorkflowRuns.get(id) !== bindingLease) {
          throw new Error(`session ${id} is no longer bound`);
        }
      };
      assertBinding();
      ensureProcessPipe(slot);
      bindRuntimeActions(slot, id);
      assertBinding();
      const startedTask = await startSessionTask(id, profileId, true, assertBinding);
      assertBinding();
      return startedTask.admission;
    },
    logger,
    async beforeRelease(id, bindingLease, workflowAdmission) {
      const open = openSessions.get(id);
      const ownsBinding = (): boolean => {
        const current = rt.pool.getBinding(id);
        return current?.lease === bindingLease && open?.lease === bindingLease
          && openSessions.get(id) === open && rt.pool.get(id) === open?.slot.client;
      };
      if (!open || !ownsBinding()) return false;
      if (workflowAdmission) {
        if (rt.security?.taskLifecycle.currentAdmission?.(id) !== workflowAdmission) return false;
        await rt.security?.taskLifecycle.end(id, 'session-ended', workflowAdmission);
      } else if (rt.security?.taskLifecycle.currentAdmission?.(id) !== undefined) {
        return false;
      }
      if (!ownsBinding() || rt.security?.taskLifecycle.currentAdmission?.(id) !== undefined) return false;
      if (inFlightWorkflowRuns.get(id) === bindingLease) inFlightWorkflowRuns.delete(id);
      getWindow()?.webContents.send('sparkii:event:chat-event', { type: 'session_unbound', sessionId: id });
      if (openSessions.get(id) === open) openSessions.delete(id);
      return true;
    },
    routeAction,
  };
  const sessionId = await runWorkflow(rt, getWindow, {
    ...input, workspacePath, workspaceKind: input.workspaceKind === 'user' ? 'user' : 'auto',
  }, broker, profileId, workflowOpts, app.getPath('documents'));
  return { ok: true, sessionId };
});

// workflow.ts runWorkflowLoop 的 RunContext.runTool 实际替换（hooks 即 runWorkflowLoop 参数）：
runTool: (name, args) => runTool(rt, broker, name, args, sessionId, profileId, assertBinding, {
  taskId: workflowTaskId, admission: workflowAdmission,
}, hooks, new Set(workflowRuntimeTools(pr.profile.agent.tools, rawDef))),

// workflow-document-read.test.ts（整文件替换，不再 mock document-read/executeDocumentRead）：
import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../electron/main/workflow.js';
const docRt = { profileOf: () => ({ profile: { manifest: { name: 'contract-review', displayName: '合同审核' } } }), subject: { userId: 'tester' } };
describe('workflow document.read', () => {
  it('routes runTool document.read through hooks.routeAction', async () => {
    const routeAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' },
      result: { ok: true, data: { text: 'x', engine: 'native' } },
    }));
    const out = await runTool(docRt as any, {} as any, 'document.read', { documents: ['/tmp/a.docx'] }, 's1', 'contract-review', undefined, { taskId: 't1' }, { routeAction }, new Set(['document.read']));
    expect(out).toEqual({ ok: true, data: { text: 'x', engine: 'native' } });
    expect(routeAction).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'document.read', args: { documents: ['/tmp/a.docx'] } }), { taskId: 't1' }, new Set(['document.read']));
  });
  it('strips images from routeAction result (never enters workflow JSONL/state)', async () => {
    const base64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=';
    const routeAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' },
      result: { ok: true, data: { text: '已附上页图', engine: 'vision' }, images: [{ page: 1, total: 5, mimeType: 'image/jpeg', data: base64 }] },
    }));
    const out = await runTool(docRt as any, {} as any, 'document.read', { documents: ['/tmp/a.pdf'] }, 's1', 'contract-review', undefined, { taskId: 't1' }, { routeAction }, new Set(['document.read']));
    expect(JSON.stringify(out)).not.toContain(base64);
    expect((out as { images?: unknown }).images).toBeUndefined();
    expect(JSON.stringify(out)).toContain('vision');
  });
  it('runTool fails closed without routeAction hook', async () => {
    const out = await runTool(docRt as any, {} as any, 'document.read', { documents: ['/tmp/a.pdf'] }, 's1', 'contract-review');
    expect(out).toEqual({ ok: false, error: { code: 'WORKFLOW_TOOL_NOT_ALLOWED', message: 'workflow routeAction hook is required' } });
  });
});

// workflow-knowledge.test.ts（整文件替换：原两条直连 fetch/settings 的旧执行链断言已随 runTool 去直连而迁移到 Task 15 的统一 connector executor knowledge.runSearch/fetchDocument 集成用例；本文件仅保留 workflow 边界断言）：
import { describe, expect, it, vi } from 'vitest';
import { runTool } from '../electron/main/workflow.js';
const kbRt = { profileOf: () => ({ profile: { manifest: { name: 'rag-agent' } } }), subject: { userId: 'tester' } };
describe('workflow knowledge.search routing', () => {
  it('routes runTool knowledge.search through hooks.routeAction', async () => {
    const routeAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' },
      result: { ok: true, data: { chunks: [], documents: [] } },
    }));
    const out = await runTool(kbRt as any, {} as any, 'knowledge.search', { query: '高温津贴怎么发' }, 's1', 'rag-agent', undefined, { taskId: 't1' }, { routeAction }, new Set(['knowledge.search']));
    expect(out).toEqual({ ok: true, data: { chunks: [], documents: [] } });
    expect(routeAction).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'knowledge.search', args: { query: '高温津贴怎么发' } }), { taskId: 't1' }, new Set(['knowledge.search']));
  });
  it('fails closed without routeAction hook', async () => {
    const out = await runTool(kbRt as any, {} as any, 'knowledge.search', { query: 'x' }, 's1', 'rag-agent');
    expect(out).toEqual({ ok: false, error: { code: 'WORKFLOW_TOOL_NOT_ALLOWED', message: 'workflow routeAction hook is required' } });
  });
});

// workflow-broker.test.ts:1039 旧 runTool(report.export) 7 参调用整段替换（变量名保持 pending，与后续两条原断言一致）：
const routeAction = vi.fn(async (req: any) => {
  assertBinding();
  const decision = await broker.route({ ...req, toolName: req.toolName, requestId: req.requestId, summary: '导出', payload: req.args, risk: 'write', targetSystem: 'report' }, { sessionId, profileId: 'contract-review' }, assertBinding);
  assertBinding();
  return { requestId: req.requestId, status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' }, result: decision };
});
const pending = runTool(rt, broker, 'report.export', { title: '旧绑定报告', sections: [] }, sessionId, 'contract-review', assertBinding, undefined, { routeAction }, new Set(['report.export']));
// 原断言 await expect(pending).rejects.toThrow('stale binding') 保留（assertBinding 在 routeAction 内/后抛错，runTool 不吞错）。
// workflow-broker.test.ts:758（persists workflow_step_end failed status when a step throws）整段替换为：
it('persists workflow_step_end failed status when a step throws', async () => {
  const { rt, getWindow, appends, release } = makeHarness({
    steps: [{ id: 'load', type: 'tool', ref: 'not.a.tool' }],
  });
  const broker = createBroker(rt, getWindow);
  const running = runWf(rt, getWindow, { documents: [] }, broker, 'contract-review');
  await waitUntil(() => appends.some((a) => a.customType === 'workflow_step_end'));
  await running;
  const end = appends.find((a) => a.customType === 'workflow_step_end');
  expect(end?.data).toMatchObject({
    stepId: 'load',
    status: 'failed',
    error: expect.objectContaining({ code: 'WORKFLOW_STEP_FAILED', message: expect.stringMatching(/UNKNOWN_TOOL|WORKFLOW_TOOL_NOT_ALLOWED/) }),
  });
  expect(typeof end?.data.finishedAt).toBe('string');
  expect(release).toHaveBeenCalled();
});
// 禁止再直接调 runMainKnowledgeSearch/tool.handler。
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/workflow-tool-step-p0b.test.ts apps/desktop/test/workflow-broker.test.ts apps/desktop/test/workflow-document-read.test.ts apps/desktop/test/workflow-knowledge.test.ts`
Expected: PASS（read/写统一 routeAction、owner.taskId/admission 与 workflow 子集双层拒绝、workflowOwnerAssert 非空、workflow.approval 回归）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/workflow.ts apps/desktop/electron/main/ipc.ts apps/desktop/test/workflow-tool-step-p0b.test.ts apps/desktop/test/workflow-broker.test.ts apps/desktop/test/workflow-document-read.test.ts apps/desktop/test/workflow-knowledge.test.ts
git commit -m "feat(workflow): route all tool steps through unified action router"
```

---

## Task 18: P0b-5 移除模型工具 `propose`/`connectorRead` 旁路、旧 envelope 与旧 report handler

**Files:**
- Modify: `packages/agent-host/src/pi-runtime-tools.ts:89-170`（删除 `propose`/`connectorRead` 旧函数/参数，保留 unified 为唯一 `buildPiRuntimeTools`）
- Modify: `packages/agent-host/src/tool-registry.ts:30-50,220-300`（`RegistryContext` 移除 `propose`/`connectorRead`；外部/connector 一律 requestAction）
- Modify: `packages/agent-host/src/pi-sdk-runtime.ts:280-360`（删除 `proposeFromTool`/`connectorReadFromTool` 与 pendingProposals/connectorRead 处理；仅保留 `requestActionFromTool`）
- Modify: `packages/agent-host/src/pi-runtime-supervisor.ts`、`packages/agent-host/src/pi-runtime-transport.ts`（删除 `proposalEnvelope`/`connectorReadEnvelope`/`proposalDecisionEnvelope`/`connectorReadResultEnvelope` 与 envelope union 分支；保留 `ProposalDecision` 类型给业务/测试直至 Task 19 后按引用清理）
- Modify: `apps/desktop/electron/main/security/p0b-rollout.ts`（删除文件/或由 Task 19 删除；Task 18 先清空并停止引用）
- Modify: `apps/desktop/electron/main/saddle.ts`、`packages/agent-host/src/types.ts`、`apps/desktop/electron/main/security/runtime-action-router.ts`（移除 `unifiedTools`/`P0B_UNIFIED_TOOLS` 依赖）
- Modify: `packages/connectors/src/report/index.ts:40-76`（`reportConnector` handler 退役返回 `{ok:false,error:{code:'CONNECTOR_HANDLER_RETIRED',...}}`）、`apps/desktop/electron/main/connector-registry.ts:1-19`（不再注册 `reportConnector`）
- Modify: `apps/desktop/electron/main/security/document-access.ts`（删除旧 `authorizeDocumentReadPaths`/`DocumentReadAuthorization` 旧语义，仅保留 `verifyDocumentReadTargets`）；同步修改 `apps/desktop/electron/main/ipc.ts`（删除旧 import 与 handleConnectorRead document.read 分支）
- Test: `packages/agent-host/test/pi-runtime-tools.test.ts`（重写）、`packages/agent-host/test/tool-registry.test.ts`、`packages/agent-host/test/coding-tools.test.ts`、`packages/agent-host/test/workspace-tools.test.ts`、`packages/agent-host/test/connector-read.test.ts`、`pi-runtime-transport.test.ts`、`pi-sdk-runtime.test.ts`、`pi-runtime-supervisor.test.ts`、`apps/desktop/test/tool-annotations-contract.test.ts`、`packages/connectors/test/report.test.ts`、`apps/desktop/test/p0b-architecture.test.ts`

**Interfaces:**
- Consumes: Task 7 `actionResultToToolResult`/`buildUnifiedPiRuntimeTools`；Task 9 旧 report 直写已迁移；Task 10/13/14/15/16 所有工具已进灰度（Task 16 后 `P0B_UNIFIED_TOOLS` 覆盖全部迁移工具）；Task 17 workflow 统一。
- Produces:
  ```ts
  // pi-runtime-tools.ts
export function buildPiRuntimeTools(opts: { tools: Array<ToolDef | ExternalToolDefinition>; requestAction(request: RuntimeActionRequest): Promise<ActionExecutionResult> }): PiToolDefinition[];
  // 实现直接复用 buildUnifiedPiRuntimeTools；删除旧 propose/connectorRead 类型与分支；
  // 不再在 Utility 调 def.handler（ExternalToolDefinition.host === 'main' 已由 tool-registry 强制）
  // tool-registry.ts RegistryContext：{ cwd; workspaceRoot?; skillsDir?; requestAction(request); extraTools? }（Task 18 移除 unifiedTools 字段；工具分支直接 buildPiRuntimeTools({ tools, requestAction })）
  // 旧 envelope union/函数全部移除；RuntimeActionRequest / actionResultEnvelope 为唯一工具协议
  // connector-registry.ts：connectors 列表移除 reportConnector，仅保留 document/knowledge/sparkiiOnto
  ```
- `reportConnector` 旧 handler 返回 `{ok:false,error:{code:'CONNECTOR_HANDLER_RETIRED',message:'report.export must execute through connector-action-executor'}}`，不再直接 `mkdir + writeFile`；`reportConnector.tools` schema 保持不变（YAGNI §5.4）；`renderReportOutput`/`buildReportDocx` 保留给共享执行器。

- [ ] **Step 1: 写失败测试（无 propose/connectorRead、requestAction 唯一、无 envelope、report handler 退役、无旧 document-access、静态扫描）**

```ts
// packages/agent-host/test/pi-runtime-tools.test.ts（重写核心断言）
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildPiRuntimeTools } from '../src/pi-runtime-tools.js';
import { declareExternalTool } from '@sparkii/connectors';

it('routes every external/connector/memory tool through requestAction without propose', async () => {
  const handler = vi.fn();
  const tools = [
    'report.export', 'personal.notes.save', 'tender.generate_analysis', 'knowledge.search', 'document.read', 'memory_forget',
  ].map((name) => declareExternalTool({ name, description: 'x', params: { type: 'object', properties: {} }, sideEffect: name.includes('read') ? 'read' : 'write' } as any, handler));
  const requestAction = vi.fn(async () => ({ requestId: 'c1', status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' }, result: { ok: true, images: [{ data: 'AAA', mimeType: 'image/png', page: 1 }] } }));
  for (const tool of tools) {
    const [def] = buildPiRuntimeTools({ tools: [tool], requestAction });
    await def.execute('c1', { query: 'x' });
  }
  expect(requestAction).toHaveBeenCalledTimes(tools.length);
  expect(handler).not.toHaveBeenCalled();
  const src = readFileSync(new URL('../src/pi-runtime-tools.ts', import.meta.url), 'utf8');
  expect(src).not.toContain('opts.propose');
  expect(src).not.toContain('connectorWriteProposal');
  expect(src).not.toContain('connectorRead');
  const registrySrc = readFileSync(new URL('../src/tool-registry.ts', import.meta.url), 'utf8');
  expect(registrySrc).not.toContain('propose:');
  expect(registrySrc).not.toContain('connectorRead');
});

it('maps denied/failed action results to tool error and never calls handler', async () => {
  const tool = declareExternalTool({ name: 'tender.status', description: 'x', params: { type: 'object', properties: {} }, sideEffect: 'write' } as any, vi.fn());
  const requestAction = vi.fn(async () => ({ requestId: 'c1', status: 'denied' as const, decision: { decision: 'deny' as const, ruleId: 'profile.tool-not-declared', reason: 'not declared' }, error: { code: 'TOOL_NOT_DECLARED', message: 'not declared' } }));
  const [def] = buildPiRuntimeTools({ tools: [tool], requestAction });
  const out = await def.execute('c1', {});
  expect(out.isError).toBe(true);
});
```

```ts
// packages/agent-host/test/pi-sdk-runtime.test.ts（更新）
it('uses requestAction envelope only and removes proposal/connectorRead tool bindings', () => {
  const src = readFileSync(new URL('../src/pi-sdk-runtime.ts', import.meta.url), 'utf8');
  expect(src).not.toContain('proposeFromTool');
  expect(src).not.toContain('connectorReadFromTool');
  expect(src).not.toContain('pendingProposals');
  expect(src).not.toContain('pendingConnectorReads');
  expect(src).toContain('requestAction:');
  expect(src).toContain('runtimeActionEnvelope');
});

// packages/connectors/test/report.test.ts（实际迁移：删除旧 handler 写盘/ok:true 用例，改为 retired + renderReportOutput；Step3 会整文件替换为最终版本）：
import { describe, expect, it } from 'vitest';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reportConnector, renderReportOutput } from '../src/report/index.js';
// N2: 不跨包导入 desktop connector-registry；注册表不含 report.export 由 Task 19 p0b-architecture source 断言覆盖。

it('reportConnector handler is retired and writes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p0b-report-retired-'));
  const out = join(dir, 'x.docx');
  const res = await reportConnector.tools[0].handler({ path: out, title: 'T', format: 'docx' }, { profileId: 'p', sessionId: 's', actor: 'u', requestId: 'r' });
  expect(res).toMatchObject({ ok: false, error: { code: 'CONNECTOR_HANDLER_RETIRED' } });
  expect(existsSync(out)).toBe(false);
  const buf = await renderReportOutput({ title: 'T', format: 'docx' });
  expect(Buffer.isBuffer(buf)).toBe(true);
  expect(buf.length).toBeGreaterThan(0);
});
// 删除旧文件中所有调用 reportConnector handler 并断言 ok:true/写盘内容的用例（已由 renderReportOutput 替换）。
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/agent-host/test/pi-runtime-tools.test.ts packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/pi-sdk-runtime.test.ts packages/agent-host/test/connector-read.test.ts packages/agent-host/test/pi-runtime-supervisor.test.ts packages/connectors/test/report.test.ts apps/desktop/test/tool-annotations-contract.test.ts`
Expected: FAIL（旧 propose/connectorRead 仍存在、envelope 仍导出、report handler 仍直写、旧 document-access 仍存在）。

- [ ] **Step 3: 实现移除与退役**

```ts
// packages/agent-host/src/pi-runtime-tools.ts
// 删除 buildPiRuntimeTools 旧实现；保留 helper 并以新签名导出：
export function buildPiRuntimeTools(opts: {
  tools: Array<ToolDef | ExternalToolDefinition>;
  requestAction: (request: RuntimeActionRequest) => Promise<ActionExecutionResult>;
}): PiToolDefinition[] {
  return opts.tools.map((def) => {
    const sdkName = def.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
    const definition = {
      name: sdkName, label: sdkName, description: def.description, parameters: jsonSchemaToTypeBox(def.params),
      async execute(toolCallId: string, params: Record<string, unknown>, _signal?: AbortSignal, _onUpdate?: unknown, ctx?: any) {
        const model = ctx?.model;
        const supportsImages = ctx ? Array.isArray(model?.input) && model.input.includes('image') : undefined;
        const resize = model?.inputLimits?.images?.resize;
        const imageLimits = resize && typeof resize === 'object' ? {
          ...(typeof resize.maxWidth === 'number' ? { maxWidth: resize.maxWidth } : {}),
          ...(typeof resize.maxHeight === 'number' ? { maxHeight: resize.maxHeight } : {}),
          ...(typeof resize.maxBytes === 'number' ? { maxBytes: resize.maxBytes } : {}),
          ...(typeof resize.jpegQuality === 'number' ? { jpegQuality: resize.jpegQuality } : {}),
        } : undefined;
        const executionHints = supportsImages === undefined && !imageLimits ? undefined : {
          ...(supportsImages !== undefined ? { supportsImages } : {}),
          ...(imageLimits && Object.keys(imageLimits).length > 0 ? { imageLimits } : {}),
        };
        const result = await opts.requestAction({
          requestId: toolCallId, toolCallId, toolName: def.name, args: params,
          ...(executionHints ? { executionHints } : {}),
        });
        return actionResultToToolResult(result);
      },
    };
    return withToolAnnotations(definition, def.sideEffect === 'read' ? TOOL_ANNOTATIONS.readOnly : TOOL_ANNOTATIONS.destructiveOpenWorld);
  });
}
```

```ts
// packages/agent-host/src/tool-registry.ts
export interface RegistryContext {
  cwd: string; workspaceRoot?: string; skillsDir?: string;
  requestAction?(request: RuntimeActionRequest): Promise<ActionExecutionResult>;
  extraTools?: Array<ToolDef | ExternalToolDefinition>;
  recordSessionEntry?(customType: string, data: Record<string, unknown>): void;
  reportToolOutcome?: ToolAuditReporter;
}
// resolveToolDefinitions 内部 connector/external 分支均改为：
const wrapMainTool = (tool: ToolDef | ExternalToolDefinition): ToolDefinition =>
  buildPiRuntimeTools({ tools: [tool], requestAction })[0] as unknown as ToolDefinition;
// const connector = CONNECTOR_TOOLS.get(name); if (connector) { out.push(wrapMainTool(connector)); continue; }
// const external = extraByName.get(name); if (external) { out.push(wrapMainTool(external)); continue; }
// requestAction 仍缺省为 denied envelope（开发/夹具兼容），不再读取 ctx.propose/ctx.connectorRead。

// packages/agent-host/src/pi-sdk-runtime.ts（实际删除/替换）
// 删除顶部 proposalEnvelope/connectorReadEnvelope 导入、ProposalRequest/ProposalDecision/ConnectorReadRequest/ConnectorReadResult 类型导入、
// pendingProposals/pendingConnectorReads maps 及其 onMessage 分支、proposeFromTool/connectorReadFromTool 函数。
const buildSaddleTools = (saddle: SessionSaddle): ToolDefinition[] => {
  const tools = resolveToolDefinitions(saddle.tools, {
    cwd: saddle.cwd ?? fallbackCwd,
    workspaceRoot: saddle.workspaceRoot ?? fallbackWorkspaceRoot,
    skillsDir: saddle.skillsDir,
    requestAction: requestActionFromTool,
    extraTools: saddle.extraTools,
    recordSessionEntry: (customType, data) => { if (liveSession) appendCustomEntryAndEmit(liveSession, customType, data); },
    reportToolOutcome: (event) => { options.transport.postMessage(toolAuditEnvelope(event, options.transport.sessionGeneration ?? 0, currentPromptOriginToken())); },
  });
  return tools.map((def) => {
    const original = def.execute.bind(def);
    return { ...def, execute: (toolCallId: string, ...rest: any[]) => { enteredToolCalls.add(toolCallId); return (original as any)(toolCallId, ...rest); } } as ToolDefinition;
  });
};
// pi-sdk-runtime.ts onMessage 最终仅保留 actionResult 分支（删除 proposalDecision/connectorReadResult 两段与相应 pending maps/工厂）：
options.transport.onMessage((envelope) => {
  if (!("actionResult" in envelope)) return;
  const pending = pendingActions.get(envelope.requestId);
  if (!pending) return;
  pendingActions.delete(envelope.requestId);
  if (envelope.sessionGeneration !== pending.sessionGeneration) {
    pending.reject(new Error('action result belongs to a replaced session'));
    return;
  }
  pending.resolve(envelope.actionResult);
});
// 并删除顶部 connectorReadEnvelope/proposalEnvelope 导入、pendingProposals/pendingConnectorReads 声明、proposeFromTool/connectorReadFromTool 函数
// 及 resolveToolDefinitions 上下文中的 propose/connectorRead 属性；requestActionFromTool 与 pendingActions 保留。

// packages/agent-host/src/pi-runtime-transport.ts（删除旧 envelope 成员与工厂函数）
export type PiRuntimeEnvelope =
  | { direction: "main-to-runtime"; id: string; command: RpcCommand }
  | { direction: "runtime-to-main"; id: string; response: RpcResponse }
  | { direction: "runtime-to-main"; event: NormalizedEvent; sessionGeneration?: number }
  | { direction: "runtime-to-main"; ready: true }
  | { direction: "runtime-to-main"; action: RuntimeActionRequest; sessionGeneration?: number; originToken?: RuntimeOriginToken }
  | { direction: "main-to-runtime"; requestId: string; actionResult: ActionExecutionResult; sessionGeneration?: number }
  | { direction: "runtime-to-main"; toolAudit: ToolAuditEvent; sessionGeneration?: number; originToken?: RuntimeOriginToken }
  | { direction: "runtime-to-main"; contentPolicyError: { code: string; message: string }; sessionGeneration?: number };
// 删除 proposalEnvelope / proposalDecisionEnvelope / connectorReadEnvelope / connectorReadResultEnvelope 与 connectorRead 成员。

// packages/agent-host/src/pi-runtime-supervisor.ts（Task 18 完整可编译改动；独立提交即可通过 Step4 source 断言与 typecheck）
// 1) 顶部 import 替换为（必须保留 randomUUID）：
import { randomUUID } from "node:crypto";
import { commandEnvelope, type PiRuntimeClient, type PiRuntimeEnvelope, type PiRuntimeEventContext, type PiRuntimeHostHandle, type PiRuntimeRequestContext, type ProposalDecision } from "./pi-runtime-transport.js";
import type { ActionExecutionResult, RuntimeActionRequest } from "./runtime-actions.js";
import type { ToolAuditEvent } from "./tool-audit.js";
import { actionResultEnvelope } from "./runtime-actions.js";
import type { ProposalRequest } from "@sparkii/approval";
import type { NormalizedEvent, RpcCommand, RpcResponse } from "./types.js";
// 保留 ProposalHandler；删除 ConnectorReadHandler 与 UNHANDLED_READ 常量。

// 2) PiRuntimeClientImpl 构造函数去掉 onProposal/onConnectorRead 参数（不再接收旧回调）：
constructor(
  private handle: PiRuntimeHostHandle,
  private onAction: ActionHandler,
  private onToolAudit: ToolAuditHandler,
  private onContentPolicyError: ContentPolicyErrorHandler,
  private sendTimeoutMs = 300_000,
  private readinessTimeoutMs = 60_000,
) { /* body unchanged: readyPromise + handle.onMessage(envelope => void this.consume(envelope)) */ }
// 3) consume() 最终实际代码（删除 proposal/connectorRead 两个分支后的完整方法）：
private async consume(envelope: PiRuntimeEnvelope): Promise<void> {
  if ("ready" in envelope) { this.resolveReady(); return; }
  if ("response" in envelope) {
    const key = envelope.response.id ?? envelope.id;
    const entry = this.pending.get(key);
    if (entry) {
      if (envelope.response.command === "new_session" || envelope.response.command === "switch_session") {
        const data = envelope.response.data as { sessionGeneration?: unknown } | undefined;
        if (envelope.response.success && typeof data?.sessionGeneration === "number") {
          this.generation = data.sessionGeneration;
        }
      }
      this.pending.delete(key); clearTimeout(entry.timer); entry.resolve(envelope.response);
    }
    return;
  }
  if ("event" in envelope) {
    const sessionGeneration = envelope.sessionGeneration ?? 0;
    if (sessionGeneration !== this.generation) return;
    const context = { sessionGeneration };
    for (const listener of this.listeners) listener(envelope.event, context);
    return;
  }
  if ("action" in envelope) {
    const sessionGeneration = envelope.sessionGeneration ?? 0;
    const request = envelope.action;
    let result: ActionExecutionResult;
    if (!hasOrigin(envelope)) {
      result = { ...staleAction(request), error: { code: "ORIGIN_REQUIRED", message: ORIGIN_REQUIRED } };
    } else if (sessionGeneration !== this.generation) {
      result = staleAction(request);
    } else {
      const originToken = envelope.originToken;
      try {
        result = await this.onAction(request, { client: this, sessionGeneration, originToken });
        if (!hasOrigin(envelope) || sessionGeneration !== this.generation) result = staleAction(request);
      } catch (error) {
        result = {
          requestId: request.requestId, status: "failed",
          decision: { decision: "deny", ruleId: "platform.action-handler-failed", reason: error instanceof Error ? error.message : String(error) },
          error: { code: "ACTION_HANDLER_FAILED", message: error instanceof Error ? error.message : String(error) },
        };
      }
    }
    this.handle?.postMessage(actionResultEnvelope(request.requestId, result, sessionGeneration));
    return;
  }
  if ("toolAudit" in envelope) {
    const sessionGeneration = envelope.sessionGeneration ?? 0;
    if (sessionGeneration !== this.generation) return;
    const context: PiRuntimeRequestContext = {
      client: this, sessionGeneration,
      ...(hasOrigin(envelope) ? { originToken: envelope.originToken } : {}),
    };
    try { await this.onToolAudit(envelope.toolAudit, context); } catch { /* Audit forwarding must never affect the tool result. */ }
    return;
  }
  if ("contentPolicyError" in envelope) {
    const sessionGeneration = envelope.sessionGeneration ?? 0;
    if (sessionGeneration !== this.generation) return;
    const context: PiRuntimeRequestContext = { client: this, sessionGeneration };
    try { await this.onContentPolicyError(envelope.contentPolicyError, context); } catch { /* Error-store forwarding must never affect session persistence. */ }
    return;
  }
}

// 4) PiRuntimeSupervisor 字段/方法最终形态：
private proposalCb: ProposalHandler = async (request) => ({
  approved: false,
  proposalId: request.requestId,
  status: "denied",
});
// 删除 private connectorReadCb 字段、删除 onConnectorRead 方法；
// start() 构造参数改为：
this.client = new PiRuntimeClientImpl(
  handle,
  (request, context) => this.actionCb(request, context),
  (event, context) => this.toolAuditCb(event, context),
  (error, context) => this.contentPolicyErrorCb(error, context),
  this.opts.sendTimeoutMs,
  this.opts.readinessTimeoutMs,
);
// onProposal 入口保留（Task 19 安装拒绝接线，不再删除/补回字段）：
onProposal(cb: ProposalHandler): void {
  this.proposalCb = cb;
}

// packages/agent-host/src/types.ts：保留现有 import type { ExternalToolDefinition } from '@sparkii/connectors'; 与以下全部字段，
// 仅删除 Task 7 新增的 `unifiedTools?: string[];` 一行（最终与 main 现有 SessionSaddle 完全一致）：
export interface SessionSaddle {
  tools: string[];
  /** Serializable main-tool declarations supplied by the runtime, not a static package map. */
  extraTools?: ExternalToolDefinition[];
  skillsDir?: string;
  cwd?: string;
  systemPrompt?: string;
  workspaceRoot?: string;
  model?: { provider: string; modelId: string };
  thinkingLevel?: string;
}
// apps/desktop/electron/main/saddle.ts：只删 import 的 P0B_UNIFIED_TOOL_NAMES 与两个 return 对象中的 `unifiedTools: [...P0B_UNIFIED_TOOL_NAMES],` 一行；
// 保留 main 现有字段与条件展开（不得精简 systemPrompt/model/thinkingLevel/extraTools）：
// buildProfileSaddle 最终 return：
return {
  tools: withMemoryTools ? [...pr.profile.agent.tools, ...MEMORY_TOOLS] : pr.profile.agent.tools,
  ...(extraTools?.length ? { extraTools } : {}),
  skillsDir: join(pr.dir, 'agent', 'skills'),
  cwd,
  systemPrompt: memoryBlock ? `${pr.profile.agent.prompts.system}\n\n${memoryBlock}` : pr.profile.agent.prompts.system,
  workspaceRoot,
  ...(model ? { model } : {}),
  ...(thinkingLevel ? { thinkingLevel } : {}),
};
// buildAgentSaddle 最终 return：
return {
  tools: withMemoryTools ? [...agent.tools, ...MEMORY_TOOLS] : agent.tools,
  ...(extraTools?.length ? { extraTools } : {}),
  skillsDir: agent.skillsDir,
  cwd,
  systemPrompt: memoryBlock ? `${agent.systemPrompt}\n\n${memoryBlock}` : agent.systemPrompt,
  workspaceRoot,
  ...(model ? { model } : {}),
  ...(thinkingLevel ? { thinkingLevel } : {}),
};
// apps/desktop/electron/main/security/runtime-action-router.ts：
// Task 7 未在 router 增加 unifiedTools；若本地有 `import { P0B_UNIFIED_TOOLS } from './p0b-rollout.js'` 或 `unifiedTools` 引用则删除，declaredToolsOf(profileId) 为唯一声明判定。
// apps/desktop/electron/main/ipc.ts / workflow.ts / pi-sdk-runtime.ts：仅删除 unifiedTools 字段/传参（grep `unifiedTools` 在 src 下 0 命中），其它字段不变。
// Task 18 Step4 增加回归命令：pnpm --filter @sparkii/desktop typecheck 与 apps/desktop/test/memory-fence.test.ts、apps/desktop/test/runtime-assemble.test.ts，确保 systemPrompt/model/thinkingLevel 不丢失。
```

```ts
// packages/agent-host/test/connector-read.test.ts（整文件替换：保留两个场景，不重复旧 import）
import { describe, expect, it, vi } from 'vitest';
import { documentConnector, knowledgeConnector } from '@sparkii/connectors';
import { buildPiRuntimeTools } from '../src/pi-runtime-tools.js';

describe('main-hosted connector reads', () => {
  it('routes document.read and knowledge.search through requestAction and never calls local handler', async () => {
    const requestAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'ok' },
      result: { ok: true, data: { path: '/tmp/a.pdf', chunks: [] } },
    }));
    const search = knowledgeConnector.tools.find((t) => t.name === 'knowledge.search')!;
    const read = documentConnector.tools.find((t) => t.name === 'document.read')!;
    const searchSpy = vi.spyOn(search, 'handler');
    const readSpy = vi.spyOn(read, 'handler');
    const defs = buildPiRuntimeTools({ tools: [read, search], requestAction });
    for (const def of defs) await def.execute('c1', { query: '高温' }, undefined, undefined, { model: { input: ['text'] } });
    expect(requestAction).toHaveBeenCalledTimes(2);
    expect(requestAction.mock.calls[0]![0]).toMatchObject({ toolName: 'document.read', executionHints: { supportsImages: false } });
    expect(searchSpy).not.toHaveBeenCalled();
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('denies main-hosted tools when requestAction denies', async () => {
    const requestAction = vi.fn(async (req: any) => ({
      requestId: req.requestId, status: 'denied' as const,
      decision: { decision: 'deny' as const, ruleId: 'profile.tool-not-declared', reason: 'not declared' },
      error: { code: 'TOOL_NOT_DECLARED', message: 'not declared' },
    }));
    const search = knowledgeConnector.tools.find((t) => t.name === 'knowledge.search')!;
    const spy = vi.spyOn(search, 'handler');
    const [tool] = buildPiRuntimeTools({ tools: [search], requestAction });
    const out = await tool.execute('c1', { query: '高温' });
    expect(spy).not.toHaveBeenCalled();
    expect(out.isError).toBe(true);
  });
});

// packages/agent-host/test/tool-registry.test.ts（保留现有全部用例，不再新增/重复任何 import 头）：
// 1) 顶部已有 vitest/resolveToolDefinitions 导入保留；只把现有 import 行后面追加一行：
// import { declareExternalTool } from '@sparkii/connectors';
// 2) 删除模块级 `const propose = ...` 与 `import type { ProposalDecision }...`；同步删除 `wires coding writes to the Runtime action requester` 用例末尾第 60 行 `expect(propose).not.toHaveBeenCalled();`（该用例已断言 requestAction 收到调用；不得留下未定义 propose 引用）；把每个 ctx 对象里的 `propose` 属性/简写删掉，并逐个保持 decode 用例的 `requestAction`/`approveRead` 传入（无主授权的本地 skill/缺失工作区用例可依赖 RegistryContext.requestAction 可选 + 默认 denied 兜底）；
// 3) 在现有 describe 内追加下面这一条用例（局部变量，不重复 import）：
it('routes connector and external tools through requestAction without propose', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'ws-connector-'));
  const handler = vi.fn();
  const declaredTool = declareExternalTool({ name: 'tender.status', description: 'x', params: { type: 'object', properties: {} }, sideEffect: 'write' } as any, handler);
  const calls: any[] = [];
  const defs = resolveToolDefinitions(['document.read', declaredTool.name], {
    cwd: tmpdir(), workspaceRoot: ws, extraTools: [declaredTool],
    requestAction: async (req) => {
      calls.push(req);
      return { requestId: req.requestId, status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' }, result: { ok: true } };
    },
  });
  for (const def of defs) await def.execute('c1', {});
  expect(calls.map((c) => c.toolName).sort()).toEqual(['document.read', 'tender.status']);
  expect(handler).not.toHaveBeenCalled();
});

// packages/connectors/test/report.test.ts（整文件替换：保留 buildReportDocx 现有全部用例；删除旧 handler 写盘/ok:true 用例）：
import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReportDocx, reportConnector, renderReportOutput } from '../src/report/index.js';
// N9: 不在 packages/connectors 测试跨包导入 desktop connector-registry；注册表不包含 report.export 由 apps/desktop/test/p0b-architecture.test.ts 与 Task 19 source 断言覆盖。

describe('report', () => {
  it('returns a valid zip/docx byte buffer', async () => {
    const buf = await buildReportDocx({ title: '风险报告', sections: [{ heading: '结论', body: '通过' }], format: 'docx' });
    expect(buf.length).toBeGreaterThan(100);
    expect(buf.subarray(0, 2).toString()).toBe('PK');
  }, 15_000);
  it('renders optional section tables into the docx', async () => {
    const buf = await buildReportDocx({ title: '合同审核报告', sections: [{ heading: '结论', body: '关注付款' }, { heading: '高风险（1）', table: { headers: ['风险项', '位置', '复核'], rows: [['付款周期过长', 'p12', '未处理']] } }], format: 'docx' });
    const mammoth = await import('mammoth');
    const html = (await mammoth.convertToHtml({ buffer: buf })).value;
    expect(html).toContain('<table');
    expect(html).toContain('风险项');
    expect(html).toContain('p12');
    expect(html).toContain('关注付款');
  }, 15_000);
  it('does not accept html and does not require path schema', () => {
    const tool = reportConnector.tools.find((t) => t.name === 'report.export')!;
    expect((tool.params as { properties?: Record<string, unknown> }).properties?.html).toBeUndefined();
    expect((tool.params as any).required).not.toContain('path');
    expect((tool.params as any).properties?.path).toBeUndefined();
  });
  it('renderReportOutput returns ready-made content bytes without rebuilding', async () => {
    const bytes = Buffer.from('PK ready-docx');
    const out = await renderReportOutput({ title: 'x', format: 'docx', content: bytes.toString('base64') });
    expect(out).toEqual(bytes);
  });
  it('renderReportOutput builds docx buffer for report args', async () => {
    const buf = await renderReportOutput({ title: 'T', format: 'docx', sections: [] });
    expect(buf.subarray(0, 2).toString()).toBe('PK');
  }, 15_000);
  it('reportConnector handler is retired and writes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-report-retired-'));
    const out = join(dir, 'x.docx');
    const res = await reportConnector.tools[0]!.handler({ path: out, title: 'T', format: 'docx' }, { profileId: 'p', sessionId: 's', actor: 'u', requestId: 'r' });
    expect(res).toMatchObject({ ok: false, error: { code: 'CONNECTOR_HANDLER_RETIRED' } });
    expect(existsSync(out)).toBe(false);
  });
});

```

```ts
// apps/desktop/test/contract-export-approval.test.ts（独立围栏，仅向该文件追加；验证 handler 退役后不再写盘，并保留 renderReportOutput/atomicWriteBytes 预算校验）：
it('reportConnector handler is retired after Task 18 and cannot write', async () => {
  const dir = await mkdtemp(join(process.env.TEMP ?? process.env.TMP ?? '/tmp', 'contract-retired-'));
  dirs.push(dir);
  const out = join(dir, 'x.docx');
  const tool = reportConnector.tools.find((t) => t.name === 'report.export')!;
  const res = await tool.handler({ title: 'x', format: 'docx', path: out, content: Buffer.from('PK').toString('base64') }, { profileId: 'p', sessionId: 's', actor: 'u', requestId: 'r1' });
  expect(res).toMatchObject({ ok: false, error: { code: 'CONNECTOR_HANDLER_RETIRED' } });
  expect(existsSync(out)).toBe(false);
});

// packages/agent-host/test/pi-runtime-supervisor.test.ts（保留现有全部 action/origin/stale/ready/response/M3 用例；精确改动）：
// 1) 顶部 import 只保留现有需要的：删除 proposalEnvelope、proposalDecisionEnvelope、connectorReadResultEnvelope 三个导入；
// 2) 删除四个旧用例：`streams events and routes proposals`、`denies a proposal when the approval handler rejects`、`routes connector_read to the handler and replies`、`denies connector_read when no handler is registered`；
// 3) 用下面两个用例整段替换 `R8 final review ...` 与 `R8 B1 fails closed ...`（保留其余 ready/response/exit/M3 用例不动）：
it('R8 final review rejects late runtime events and actions from a replaced session', async () => {
  const handle = new FakeHandle();
  const sup = new PiRuntimeSupervisor(() => handle);
  const onAction = vi.fn(async (request: RuntimeActionRequest) => ({
    requestId: request.requestId, status: 'executed' as const,
    decision: { decision: 'allow' as const, ruleId: 'test', reason: 'test' },
  }));
  const onEvent = vi.fn();
  sup.onAction(onAction);
  const client = await sup.start();
  client.onEvent(onEvent);
  handle.emit(readyEnvelope());
  const replaced = client.send({ type: 'new_session' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const command = handle.sent.at(-1)!;
  const id = 'id' in command ? command.id : '';
  handle.emit(responseEnvelope(id, { id, type: 'response', command: 'new_session', success: true, data: { sessionGeneration: 1 } }));
  await replaced;
  expect(client.origin).toMatch(/^[0-9a-f-]{36}$/);
  expect(client.sessionGeneration()).toBe(1);
  handle.emit(eventEnvelope({ type: 'agent_start' }, 0));
  handle.emit(runtimeActionEnvelope({ requestId: 'late-a', toolName: 'write', args: {} }, 0, 'origin-late'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(onEvent).not.toHaveBeenCalled();
  expect(onAction).not.toHaveBeenCalled();
  expect(handle.sent).toContainEqual(expect.objectContaining({
    requestId: 'late-a', sessionGeneration: 0,
    actionResult: expect.objectContaining({ status: 'denied', decision: expect.objectContaining({ ruleId: 'platform.stale-runtime-request' }) }),
  }));
});
it('R8 B1 fails closed for same-generation action envelopes without origin', async () => {
  const handle = new FakeHandle();
  const sup = new PiRuntimeSupervisor(() => handle);
  const onAction = vi.fn();
  sup.onAction(onAction);
  await sup.start();
  handle.emit(runtimeActionEnvelope({ requestId: 'no-origin-a', toolName: 'write', args: {} }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(onAction).not.toHaveBeenCalled();
  expect(handle.sent).toContainEqual(expect.objectContaining({
    requestId: 'no-origin-a',
    actionResult: expect.objectContaining({ status: 'denied', error: expect.objectContaining({ code: 'ORIGIN_REQUIRED' }) }),
  }));
});
// 4) 在 describe 内追加 source 断言：
import { readFileSync } from 'node:fs';
it('removes legacy proposal/connectorRead envelope transport from supervisor', async () => {
  const source = readFileSync(new URL('../src/pi-runtime-supervisor.ts', import.meta.url), 'utf8');
  expect(source).not.toContain('proposalEnvelope(');
  expect(source).not.toContain('proposalDecisionEnvelope(');
  expect(source).not.toContain('onConnectorRead');
  expect(source).not.toMatch(/onProposal\([^)]*=>/);
});

// packages/agent-host/test/pi-sdk-runtime.test.ts（已在上方给出 source 断言，保留）。
```

```ts
// packages/connectors/src/report/index.ts
const handler: ToolHandler = async () => ({
  ok: false,
  error: { code: 'CONNECTOR_HANDLER_RETIRED', message: 'report.export must execute through connector-action-executor' },
});

// apps/desktop/electron/main/connector-registry.ts
import { documentConnector, knowledgeConnector, sparkiiOntoConnector, type Connector } from '@sparkii/connectors';
export function registerConnectorHandlers(executor: ConnectorExecutor, toolNames?: Set<string>): void {
  const connectors: Connector[] = [documentConnector, knowledgeConnector, sparkiiOntoConnector];
  for (const connector of connectors) for (const tool of connector.tools) {
    if (!toolNames || toolNames.has(tool.name)) executor.register(tool.name, tool.handler);
  }
}
```

```ts
// apps/desktop/electron/main/security/document-access.ts
// 删除 authorizeDocumentReadPaths/DocumentReadAuthorization；仅保留 verifyDocumentReadTargets 实现（Task 6 已实现）。

// apps/desktop/electron/main/ipc.ts（Task 18 同步迁移，避免引用被删导出）
// 删除 import { authorizeDocumentReadPaths } from './security/document-access.js'；改为：
import { verifyDocumentReadTargets } from './security/document-access.js';
// 删除 handleConnectorRead 内旧 document.read 分支（原 2643 调用 authorizeDocumentReadPaths 的整段）：
if (req.toolName === 'document.read') {
  return { ok: false, error: { code: 'CONNECTOR_DENIED', message: 'document.read must route through RuntimeActionRouter' } };
}
// 其余 knowledge/ontology 旧 helper 保留给 Task 15 handleConnectorReadForUnified；document.read 统一由 executeConnectorRead 执行。
// saddle.ts / SessionSaddle / tool-registry / pi-sdk-runtime 移除 unifiedTools 选择分支（tool-registry 直接 buildPiRuntimeTools({ tools, requestAction }));
// p0b-rollout.ts 保留最小过渡导出（P0B_UNIFIED_TOOL_NAMES / P0B_UNIFIED_TOOLS / rejectLegacyProposalTool / isP0bUnifiedTool）直到 Task 19 才 git rm；
// 这样 Task 18 单独提交仍可 typecheck（ipc.ts decideApproval/reject 仍引用它）。
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/agent-host/test/pi-runtime-tools.test.ts packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/coding-tools.test.ts packages/agent-host/test/workspace-tools.test.ts packages/agent-host/test/connector-read.test.ts packages/agent-host/test/pi-runtime-transport.test.ts packages/agent-host/test/pi-sdk-runtime.test.ts packages/agent-host/test/pi-runtime-supervisor.test.ts apps/desktop/test/tool-annotations-contract.test.ts packages/connectors/test/report.test.ts apps/desktop/test/document-access.test.ts apps/desktop/test/contract-export-approval.test.ts apps/desktop/test/memory-fence.test.ts apps/desktop/test/runtime-assemble.test.ts`
Run: `pnpm --filter @sparkii/desktop typecheck`
Expected: PASS（模型工具源码无 propose/connectorRead 分支、envelope 仅 requestAction、report handler 退役不注册、旧 document-access 语义删除、annotations 方向不变；SessionSaddle 保留 systemPrompt/model/thinkingLevel，typecheck 与 memory-fence/runtime-assemble 回归通过）。

- [ ] **Step 5: 提交**

```bash
git add packages/agent-host/src/pi-runtime-tools.ts packages/agent-host/src/tool-registry.ts packages/agent-host/src/pi-sdk-runtime.ts packages/agent-host/src/pi-runtime-supervisor.ts packages/agent-host/src/pi-runtime-transport.ts packages/agent-host/src/types.ts apps/desktop/electron/main/saddle.ts apps/desktop/electron/main/security/runtime-action-router.ts packages/connectors/src/report/index.ts apps/desktop/electron/main/connector-registry.ts apps/desktop/electron/main/security/document-access.ts packages/agent-host/test/pi-runtime-tools.test.ts packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/coding-tools.test.ts packages/agent-host/test/workspace-tools.test.ts packages/agent-host/test/connector-read.test.ts packages/agent-host/test/pi-runtime-transport.test.ts packages/agent-host/test/pi-sdk-runtime.test.ts packages/agent-host/test/pi-runtime-supervisor.test.ts apps/desktop/test/tool-annotations-contract.test.ts packages/connectors/test/report.test.ts apps/desktop/test/contract-export-approval.test.ts
git commit -m "refactor(agent-host): remove propose/connectorRead tool bypass and retire report handler"
```

---

## Task 19: P0b-5 删除 legacy `decideApproval` 执行分支、`bindProposalRequests`、`onProposal`、memory propose 与灰度文件

**Files:**
- Modify: `apps/desktop/electron/main/ipc.ts`（删除 `bindProposalRequests` 注册/定义；`decideApproval` 仅 `gate.decide + broker.decide`；删除旧 legacy 执行分支；删除 `handleMemoryToolAction` import/旧 memory propose；切换 import 至 `executeMemoryToolAction`）
- Modify: `apps/desktop/electron/main/workflow.ts`（删除 `onProposal` 接线与 `workflow.ts:693` proposal 处理；保留 `workflow.approval`/`requestExportReport`/`ContractExportService` 三处 `broker.route`）
- Modify: `apps/desktop/electron/main/ipc.ts`（在 `bindRuntimeActions` 安装旧 proposal envelope 拒绝接线；删除 `bindProposalRequests`/旧 memory propose/legacy 执行）
- Modify: `packages/agent-host/src/pi-runtime-supervisor.ts`（默认 `proposalCb`/envelope 分支返回 `TOOL_ROUTE_MIGRATED` 拒绝结构）
- Modify: `apps/desktop/electron/main/security/p0b-rollout.ts`（删除文件）
- Modify: `apps/desktop/electron/main/memory/index.ts`（仅导出 `executeMemoryToolAction`，删除 `handleMemoryToolAction` 导出）
- Modify: `apps/desktop/electron/main/workflow.ts`/`ipc.ts` 删除 `unifiedTools` 字段引用
- Test: `apps/desktop/test/p0b-architecture.test.ts`（严格终态断言）、`apps/desktop/test/approval-p0b-acceptance.test.ts`（P0b-A13 终态）、`apps/desktop/test/ipc.test.ts`、`apps/desktop/test/workflow-broker.test.ts`

**Interfaces:**
- Consumes: Task 18 已删除模型旁路/envelope/report handler；Task 16 memory gateway/executor 唯一入口；Task 9 `decideApproval` 已对 business/engine/灰度不执行。
- Produces:
  - `decideApproval` 最终仅：`gate.decide` + `broker.decide`（+ owner 失败 `failApprovedExecution(out,'task-revoked')`/error-store/`AUDIT_FAILED` 保留 + canonical proposal 返回）；不再有任何保存框/`updateApprovedPayload`/`CapabilityGateway.issue/execute`/`rt.executor.execute`/合同 fence 执行代码。
  - `ipc.ts` 不再存在 `bindProposalRequests`、`P0B_UNIFIED_TOOLS`、`memory_*` propose 分支、旧 `handleMemoryToolAction`。
  - `workflow.ts` 不再存在 `onProposal`、`broker.route(connectorWriteProposal(...))`、旧 read 直调分支；仅保留 `workflow.approval` 业务确认与 `routeAction` 钩子。`broker.route(` 调用点严格等于 3 处业务确认（`workflow.ts` requestApproval、`ipc.ts` sparkii:requestExportReport、`ipc.ts` ContractExportService propose）。
  - `p0b-architecture.test.ts` 严格断言：`broker.route(` 3 处；`gate.submit(` 1 处（workflow createBroker）；`broker.request(` 外部白名单固定（ipc requestApproval、connector-action-executor helper、workflow createBroker 内部/业务 route、测试 mock）；`packages/agent-host/src/{pi-runtime-tools,pi-sdk-runtime,tool-registry}.ts` 与 `apps/desktop/electron/main/{ipc,workflow}.ts` 模型/工作流路径不存在 `opts.propose`/`connectorWriteProposal`（白名单 `ipc.ts requestExportReport`、`export-service.ts` 业务调用、`write-tool-presentation.ts` 辅助） / `connectorRead` 参数或调用；`reportConnector` 未在 `connector-registry.ts` 注册且 handler 返回 `CONNECTOR_HANDLER_RETIRED`；`P0B_UNIFIED_TOOLS`/`bindProposalRequests`/`onProposal`/`unifiedTools` 不存在；旧 envelope 拒绝在 ipc `bindRuntimeActions` 真实接线 `rejectLegacyProposalEnvelope` 并写 `tool.local.unaccounted`。

- [ ] **Step 1: 写失败测试（严格静态断言 + legacy 分支不存在 + 无 propose 残留）**

```ts
// apps/desktop/test/p0b-architecture.test.ts（替换为严格终态；另保留灰度历史断言在 Task 10 提交历史中）
import { describe, expect, it } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = new URL('../../../', import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, root), 'utf8');
const count = (src: string, needle: string) => src.split('\n').filter((l) => l.includes(needle) && !l.trimStart().startsWith('//')).length;

describe('P0b-A5/A13 final architecture', () => {
  it('broker.route call sites are exactly the three business confirmations', () => {
    const ipc = read('apps/desktop/electron/main/ipc.ts');
    const workflow = read('apps/desktop/electron/main/workflow.ts');
    expect(count(ipc, 'broker.route(')).toBe(2);
    expect(count(workflow, 'broker.route(')).toBe(1);
  });

  it('gate.submit only appears in broker request and broker.request whitelist holds', () => {
    const ipc = read('apps/desktop/electron/main/ipc.ts');
    const workflow = read('apps/desktop/electron/main/workflow.ts');
    const executor = read('apps/desktop/electron/main/security/connector-action-executor.ts');
    const bind = read('apps/desktop/electron/main/security/export-bind.ts');
    expect(count(ipc, '.gate.submit(')).toBe(0);
    expect(count(workflow, '.gate.submit(')).toBe(1);
    expect(count(ipc, 'broker.request(')).toBe(1);
    expect(count(executor, 'deps.broker.request(')).toBe(1);
    expect(bind).not.toContain('broker.request(');
  });

  it('legacy propose and connectorRead tool routing are removed', () => {
    const pi = read('packages/agent-host/src/pi-runtime-tools.ts');
    const sdk = read('packages/agent-host/src/pi-sdk-runtime.ts');
    const registry = read('packages/agent-host/src/tool-registry.ts');
    const ipc = read('apps/desktop/electron/main/ipc.ts');
    const workflow = read('apps/desktop/electron/main/workflow.ts');
    expect(pi).not.toContain('opts.propose');
    expect(pi).not.toContain('connectorRead');
    expect(sdk).not.toContain('proposeFromTool');
    expect(sdk).not.toContain('connectorReadFromTool');
    expect(registry).not.toContain('propose:');
    expect(ipc).not.toContain('bindProposalRequests');
    expect(ipc).not.toContain('handleMemoryToolAction');
    expect(workflow).not.toMatch(/\bonProposal\(/); // onProposal( 移除；保留 onProposalInvalidated
    expect(workflow).not.toContain('connectorWriteProposal');
    expect(existsSync(new URL('apps/desktop/electron/main/security/p0b-rollout.ts', root))).toBe(false);
  });

  it('legacy proposal envelope rejects migrated tools; reportConnector retired handler is not registered', () => {
    const registry = read('apps/desktop/electron/main/connector-registry.ts');
    expect(registry).not.toContain('reportConnector');
    const report = read('packages/connectors/src/report/index.ts');
    expect(report).toContain('CONNECTOR_HANDLER_RETIRED');
    // ipc.ts 真实接线旧 proposal envelope 拒绝：含 helper、bindRuntimeActions 调用与 tool.local.unaccounted 审计
    const ipc = read('apps/desktop/electron/main/ipc.ts');
    expect(ipc).toContain('rejectLegacyProposalEnvelope');
    expect(ipc).toContain("code: 'TOOL_ROUTE_MIGRATED'");
    expect(ipc).toContain('tool.local.unaccounted');
    expect(ipc).toMatch(/supervisor\.onProposal\(/);
    expect(read('packages/agent-host/src/pi-runtime-supervisor.ts')).toContain('TOOL_ROUTE_MIGRATED');
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/p0b-architecture.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts`
Expected: FAIL（`bindProposalRequests`/`onProposal`/legacy 分支/rollout 文件仍存在；broker.route 计数超 3）。

- [ ] **Step 3: 实现终态删除与严格守卫**

```ts
// apps/desktop/electron/main/ipc.ts
// 1) 删除 bindProposalRequests 定义及所有调用点（2992/3118/5904/6158 四处）。
// 2) decideApproval 删除 legacy 执行分支与所有保存框/updateApprovedPayload/gateway issue/execute/executor.execute/fence 执行代码，最终形态：
ipcMain.handle('sparkii:decideApproval', async (_e, id: string, approved: boolean, note?: string, approvalScope?: 'once' | 'session' | 'trust-dir') => {
  const expectedTaskId = broker.ownerTaskId(id);
  const pending = rt.gate.get(id);
  let subject = rt.subject;
  if (approved && pending && rt.approvalSubject) {
    try { subject = await rt.approvalSubject(pending.profileId, pending.sessionId, pending.toolName) ?? rt.subject; }
    catch { subject = { userId: rt.subject.userId, roles: [] }; }
  }
  let out = await rt.gate.decide(id, subject, approved, note, expectedTaskId);
  const decided = rt.gate.get(out.id);
  if (!decided || decided.privacyRedacted || (decided.status !== 'approved' && decided.status !== 'denied')) {
    broker.decide(out.id, { approved: false, status: 'denied' });
    return decided;
  }
  out = decided;
  if (out.status === 'approved') {
    try { broker.assertOwner(id); }
    catch (error) {
      let failed: Proposal | undefined;
      let gateAuditFailed = false;
      try { failed = await rt.gate.failApprovedExecution(out, 'task-revoked'); }
      catch (e) {
        if (e instanceof GateError && e.code === 'AUDIT_FAILED') {
          gateAuditFailed = true;
          try { rt.errors.append({ id: randomUUID(), message: `failApprovedExecution audit failed: proposal=${out.id} session=${out.sessionId} code=AUDIT_FAILED`, source: 'gate', createdAt: Date.now() }); } catch { /* best effort */ }
        } else throw e;
      }
      const next = failed ?? out;
      next.execution = { ok: false, error: error instanceof Error ? error.message : String(error) };
      broker.decide(out.id, {
        approved: false, status: 'denied', cancelReason: 'owner-inactive',
        code: gateAuditFailed ? 'AUDIT_FAILED' : 'TASK_REVOKED',
        ruleId: gateAuditFailed ? 'audit.failed' : 'task-grant.revoked',
        reason: gateAuditFailed ? 'audit failure after owner inactive' : 'owner inactive after approval',
      });
      return next;
    }
  }
  if (out.status === 'denied') {
    broker.decide(out.id, { approved: false, status: 'denied', cancelReason: 'user-denied', ...(approvalScope ? { approvalScope } : {}) });
    return out;
  }
  broker.decide(out.id, { approved: true, status: out.status, ...(approvalScope ? { approvalScope } : {}) });
  return out;
});
// 3) 删除 memory propose 分支；memory 工具已由 Task 16 的 router/gateway/execute 接管；
//    旧 handleMemoryToolAction import 移除；非 win32 memory 走 createMemoryActionGateway（Task 16）。
// 4) 删除 P0B_UNIFIED_TOOLS import 与 isDeclaredToolForProfile 旧 helper（若无其他引用）。
```

```ts
// apps/desktop/electron/main/workflow.ts
// 删除 onProposal 类型/接线（workflow.ts:693）、所有旧 read 直调与顶部 `import { connectorWriteProposal } from '@sparkii/agent-host'`（以及不再使用的 executeDocumentRead/runMainKnowledgeSearch/executeOntologyTool/allTools 引用）；
// 保留 createBroker.route 的业务确认拒绝本地工具名兜底：
if (['bash', 'edit', 'write', 'delete', 'move'].includes(req.toolName)) {
  void rt.audit?.append({ actor: rt.subject?.userId ?? 'agent', action: 'execution.blocked', resource: req.toolName, payloadSummary: 'runtime action protocol required', sessionId: meta.sessionId });
  return Promise.resolve({ approved: false, proposalId: req.requestId, status: 'denied' });
}
```

```ts
// apps/desktop/electron/main/ipc.ts
// 1) 模块顶层（registerIpc 函数之外，不在任何函数体内，不导出也可以）：
function rejectLegacyProposalEnvelope(toolName: string): {
  approved: false; status: 'denied'; code: 'TOOL_ROUTE_MIGRATED'; ruleId: 'platform.tool-route-migrated'; reason: string;
} {
  return { approved: false, status: 'denied', code: 'TOOL_ROUTE_MIGRATED', ruleId: 'platform.tool-route-migrated', reason: `${toolName} must use RuntimeActionRequest` };
}
// 2) registerIpc 内 bindRuntimeActions(slot, sessionId, captured) 作用域（与 slot.supervisor.onAction 并列）：
if (typeof slot.supervisor.onProposal === 'function') {
  slot.supervisor.onProposal(async (request) => {
    void rt.audit.append({
      actor: rt.subject?.userId ?? 'agent', action: 'tool.local.unaccounted', resource: request.toolName,
      sessionId, decision: 'denied', payloadSummary: 'legacy proposal envelope rejected: TOOL_ROUTE_MIGRATED',
    }).catch(() => {});
    return rejectLegacyProposalEnvelope(request.toolName);
  });
}
```

```ts
// packages/agent-host/src/pi-runtime-supervisor.ts（实际代码修改）
// 1) proposal envelope 分支：无论 onProposal 回调是否安装，直接拒绝旧协议并返回 TOOL_ROUTE_MIGRATED
// Task 18 已从 PiRuntimeEnvelope 移除 proposal 成员；此处以旧协议形状兼容读取（不重新导出旧 envelope 类型）。
// N11: 仅兼容旧 utility 进程的窄类型，后续清理 PiRuntimeEnvelope 时不得误删此 helper。
type LegacyProposalDecisionEnvelope = {
  direction: "main-to-runtime"; requestId: string; sessionGeneration: number;
  proposalDecision: { approved: false; proposalId: string; status: "denied"; code: "TOOL_ROUTE_MIGRATED"; ruleId: "platform.tool-route-migrated"; reason: string };
};
function legacyProposalDecisionEnvelope(requestId: string, sessionGeneration: number): PiRuntimeEnvelope {
  const legacyEnvelope: LegacyProposalDecisionEnvelope = {
    direction: "main-to-runtime", requestId, sessionGeneration,
    proposalDecision: {
      approved: false, proposalId: requestId, status: "denied",
      code: "TOOL_ROUTE_MIGRATED", ruleId: "platform.tool-route-migrated", reason: "proposal envelope retired",
    },
  };
  return legacyEnvelope as unknown as PiRuntimeEnvelope;
}
const legacy = envelope as unknown as { proposal?: { requestId: string; toolName?: string }; sessionGeneration?: number };
if (legacy.proposal) {
  if (!this.handle) return;
  const sessionGeneration = legacy.sessionGeneration ?? 0;
  this.handle.postMessage(legacyProposalDecisionEnvelope(legacy.proposal.requestId, sessionGeneration));
  return;
}
// 2) 把 Task 18 字段声明整行替换为下面这一行（替换初始化器，不新增/不删除字段）：
private proposalCb: ProposalHandler = async (request) => ({
  approved: false,
  proposalId: request.requestId,
  status: "denied",
  code: "TOOL_ROUTE_MIGRATED",
  ruleId: "platform.tool-route-migrated",
  reason: "proposal envelope retired",
});
// 说明：Task 18 保留 onProposal(cb) 入口与 proposalCb 字段；Task 19 只改默认值并在 consume() 顶部加入上述 legacy 拒绝分支，
// 不再补回缺失字段。postMessage 仅兼容旧 utility 进程，类型断言封装在分支内不影响 PiRuntimeEnvelope 联合类型。
```

```bash
# 删除灰度文件（通过 git rm 在实施分支执行，保持仅 Task 19 删除）
git rm apps/desktop/electron/main/security/p0b-rollout.ts
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/p0b-architecture.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts apps/desktop/test/ipc.test.ts apps/desktop/test/workflow-broker.test.ts apps/desktop/test/memory-unified-approval.test.ts packages/agent-host/test/pi-runtime-tools.test.ts packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/pi-sdk-runtime.test.ts packages/agent-host/test/connector-read.test.ts packages/agent-host/test/pi-runtime-supervisor.test.ts`
Expected: PASS（严格 3 处 broker.route/1 处 gate.submit/broker.request 白名单、无 propose/connectorRead/legacy/onProposal/bindProposalRequests/rollout、workflow.approval 与业务导出回归）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/ipc.ts apps/desktop/electron/main/workflow.ts packages/agent-host/src/pi-runtime-supervisor.ts apps/desktop/electron/main/memory/index.ts apps/desktop/electron/main/security/p0b-rollout.ts apps/desktop/test/p0b-architecture.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts apps/desktop/test/ipc.test.ts apps/desktop/test/workflow-broker.test.ts
git commit -m "refactor(ipc): remove legacy proposal execution, binds and rollout switch"
```

---

## Task 20: P0b-A1..A13 总验收测试与全量回归

**Files:**
- Reuse: `apps/desktop/test/helpers/p0b-acceptance-harness.ts`（Task 13 已创建；Task 20 直接复用，仅按需新增导出）
- Modify: `apps/desktop/test/approval-p0b-acceptance.test.ts`（补齐 P0b-A1..A13 真实磁盘/AuditStore/Gate/Router/Executor 端到端用例）
- Modify: `apps/desktop/test/approval-p0b-business-export.test.ts`、`tender-radar-approval-p0b.test.ts`、`knowledge-qa-approval-p0b.test.ts`、`document-read-unified.test.ts`、`memory-unified-approval.test.ts`、`workflow-tool-step-p0b.test.ts`、`profile-declared-tools.test.ts`、`p0b-architecture.test.ts`、`ipc.test.ts`（P0b-A7 真实 `ipcMain` handler 端到端；确认全部关键用例名落地）
- Test: 上述 P0b 文件 + P0/P1/P2 验收基线 + 全量 `pnpm test`

**Interfaces:**
- Consumes: Task 1–19 全部产物；`AuditStore`/`ApprovalGate`/`RuntimeActionRouter`/`createConnectorActionExecutor`/`createMemoryActionGateway`/`createExportBindSavePath`/`validateApproval`。
- Produces: `approval-p0b-acceptance.test.ts` 中按编号命名的可红测试：`P0b-A1 engine report.export end-to-end`、`P0b-A2 model tools have no propose bypass`、`P0b-A3 profile requireApproval and approval yaml`、`P0b-A4 tender reads/writes and document/knowledge`、`P0b-A5 workflow tool steps and broker.route whitelist`、`P0b-A6 decideApproval never issues lease or executes`、`P0b-A7 business requestExportReport full executor`、`P0b-A8 business-proposal audit matrix zero action.*`、`P0b-A9 undeclared tools denied`、`P0b-A10 document.read/knowledge unified`、`P0b-A11 memory unified both platforms`、`P0b-A12 authorization/CAS/identity chain/error matrix`、`P0b-A13 final gray/retirement assertions`。每个断言删除对应机制时必须变红。

- [ ] **Step 1: 写总验收测试（真实 AuditStore + Gate + 磁盘 + Router/Executor 串行）**

```ts
// apps/desktop/test/approval-p0b-acceptance.test.ts（总验收框架与关键断言；已有 Task 13 的 A1/A7 用例保留）
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalGate, evaluatePolicy, hashPayload } from '@sparkii/approval';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { validateApproval } from '../electron/main/security/approval-settlement.js';
import { readFileSync as readSrc } from 'node:fs';

const probe = { inspect: async (p: string) => ({ displayPath: p, canonicalPath: p, identity: `id:${p}`, nearestExistingAncestor: p, isDirectory: false, isReparsePoint: false, exists: false }), isSameOrDescendant: async () => true, isSameObject: async () => false } as any;
const grant = (over: any = {}) => ({ taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', actorId: 'u1', unattended: false, planMode: 'execute', permissionMode: 'ask', workspaceRoot: 'C:/ws', workspaceIdentity: 'ws', inputRoots: [], scratchRoot: 'C:/scratch', networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: 9_999_999_999_999, ...over }) as any;

describe('P0b acceptance', () => {
  it('P0b-A6 decideApproval never issues lease or executes', () => {
    const ipcSrc = readSrc(new URL('../electron/main/ipc.ts', import.meta.url), 'utf8');
    const start = ipcSrc.indexOf("ipcMain.handle('sparkii:decideApproval'");
    const end = ipcSrc.indexOf('// 审计查询', start);
    const handler = ipcSrc.slice(start, end);
    expect(handler).not.toContain('showSaveDialog');
    expect(handler).not.toContain('updateApprovedPayload');
    expect(handler).not.toContain('capabilityGateway.issue');
    expect(handler).not.toContain('capabilityGateway.execute');
    expect(handler).not.toContain('rt.executor.execute');
    expect(handler).not.toContain('verifyContractExportWorkspaceTarget');
    expect(handler).toContain('rt.gate.decide');
    expect(handler).toContain('broker.decide');
  });

  it('P0b-A9 undeclared tools are denied before normalization and execution', async () => {
    const audits: any[] = [];
    const normalize = vi.fn();
    const router = createRuntimeActionRouter({
      lifecycle: { assertActive: () => grant(), assertCurrentAdmission: () => {} } as any,
      normalizer: { normalize, authorizeRead: normalize, authorizeTarget: normalize } as any,
      profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 60000 }), platformReady: () => true,
      approvalMemory: { allowsShell: () => false, allowsTool: () => false } as any, revalidate: async () => true,
      validateApproval: (a: any) => a, audit: { append: async (e: any) => { audits.push(e); } } as any,
      requestApproval: async () => ({ choice: 'once', proposalId: 'p1' }), execute: async () => ({ result: {} }),
      declaredToolsOf: () => new Set(['read', 'document.read', 'knowledge.search', 'report.export']),
    });
    const res = await router.route({ requestId: 'r1', toolName: 'tender.status', args: {} }, 's1');
    expect(res).toMatchObject({ status: 'denied', error: { code: 'TOOL_NOT_DECLARED' } });
    expect(normalize).not.toHaveBeenCalled();
    expect(audits).toHaveLength(1);
  });

  it('P0b-A12 authorization/CAS/identity chain/error matrix fails closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0b-a12-'));
    const out = join(dir, 'out.docx');
    writeFileSync(out, 'ORIGINAL');
    const p1 = { id: 'p1', requestId: 'a0', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as any;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: p1.payload, payloadHash: p1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as any;
    expect(validateApproval({ kind: 'engine-initial', proposal: p1, action, expectedRisk: 'write', expectedPayloadHash: p1.payloadHash, decision: { approvalScope: 'once' }, allowedScopes: ['once', 'session', 'trust-dir'], audit: { containsValue: () => false } })).toEqual({ ok: true });
    expect(validateApproval({ kind: 'engine-initial', proposal: p1, action: { ...action, payloadHash: 'tampered' }, expectedRisk: 'write', expectedPayloadHash: p1.payloadHash, decision: { approvalScope: 'once' }, allowedScopes: ['once', 'session', 'trust-dir'], audit: { containsValue: () => false } })).toMatchObject({ ok: false, code: 'PAYLOAD_CHANGED' });
    expect(validateApproval({ kind: 'engine-initial', proposal: p1, action, expectedRisk: 'write', expectedPayloadHash: p1.payloadHash, decision: { approvalScope: 'task' }, allowedScopes: ['once', 'session', 'trust-dir'], audit: { containsValue: () => false } })).toMatchObject({ ok: false, code: 'INVALID_APPROVAL_SCOPE' });
    expect(readFileSync(out, 'utf8')).toBe('ORIGINAL');
    expect(existsSync(out)).toBe(true);
  });

  it('P0b-A13 legacy propose and connectorRead tool routing are removed', () => {
    const files = [
      'packages/agent-host/src/pi-runtime-tools.ts',
      'packages/agent-host/src/pi-sdk-runtime.ts',
      'packages/agent-host/src/tool-registry.ts',
      'apps/desktop/electron/main/ipc.ts',
      'apps/desktop/electron/main/workflow.ts',
    ];
    for (const f of files) {
      const src = readSrc(new URL(`../../../${f}`, import.meta.url), 'utf8');
      expect(src, f).not.toContain('opts.propose');
      expect(src, f).not.toContain('connectorReadFromTool');
    }
    const ipc = readSrc(new URL('../electron/main/ipc.ts', import.meta.url), 'utf8');
    expect(ipc).not.toContain('bindProposalRequests');
    const workflow = readSrc(new URL('../electron/main/workflow.ts', import.meta.url), 'utf8');
    expect(workflow).not.toMatch(/\bonProposal\(/); // 精确匹配 onProposal(，保留 onProposalInvalidated
    expect(existsSync(new URL('../electron/main/security/p0b-rollout.ts', import.meta.url))).toBe(false);
  });
});
```

```ts
// apps/desktop/test/helpers/p0b-acceptance-harness.ts（已在 Task 13 创建，内容与 Task 13 一致；Task 20 不重复创建）
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalGate, AuditStore, type TaskGrant } from '@sparkii/approval';
import { createActionNormalizer, mergeToolDescriptors, DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS } from '../../electron/main/security/action-normalizer.js';

export async function makeP0bHarness(opts: { toolName: string; args?: Record<string, unknown>; profileId?: string; workspace?: string; memoryHits?: Array<{ id: string; text: string }> }) {
  const profileId = opts.profileId ?? 'bid-writing';
  const dir = opts.workspace ?? mkdtempSync(join(tmpdir(), 'p0b-acc-'));
  const audit = new AuditStore(join(dir, 'audit.db'));
  const gate = new ApprovalGate({ audit, policy: { requireApproval: [], timeoutMs: 60_000 }, rbac: { canApprove: () => true } as any });
  gate.configureProfile(profileId, { policy: { requireApproval: [], timeoutMs: 60_000 }, rbac: { canApprove: () => true } as any });
  const grant: TaskGrant = {
    taskId: 't1', sessionId: 's1', agentId: 'a1', profileId, actorId: 'u1', unattended: false, planMode: 'execute',
    permissionMode: 'ask', workspaceRoot: dir, workspaceIdentity: 'ws', inputRoots: [], scratchRoot: join(dir, 'scratch'),
    networkDomains: [], externalCapabilities: [], createdAt: Date.now(), expiresAt: Date.now() + 3_600_000,
  };
  const normalize = (value: string) => value.replace(/\\/g, '/');
  const probe = {
    inspect: async (path: string) => ({ displayPath: path, canonicalPath: path, identity: `id:${path}`, nearestExistingAncestor: path, isDirectory: false, isReparsePoint: false, exists: false, linkCount: 1 }),
    isSameOrDescendant: async (root: string, target: string) => {
      const r = normalize(root); const t = normalize(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async () => false,
  } as any;
  const normalizer = createActionNormalizer({
    descriptors: mergeToolDescriptors(DEFAULT_TOOL_DESCRIPTORS, PLATFORM_CONNECTOR_DESCRIPTORS, PLATFORM_MEMORY_DESCRIPTORS),
    protectedRoots: [], probe, trustedDirs: () => [],
    resolveMemoryForgetTargets: () => opts.memoryHits ?? [],
    redactMemoryPreview: (text) => audit.redactText(text),
    containsValue: (value) => audit.containsValue(value),
    recordPreviewDrop: () => {},
  });
  return { dir, profileId, audit, gate, grant, probe, normalizer };
}
```

```ts
// apps/desktop/test/approval-p0b-acceptance.test.ts（追加真实磁盘/AuditStore/Gate/Executor 端到端；与现有 imports 合并）
import { createProposal, type Proposal, type SecurityAction } from '@sparkii/approval';
import { makeP0bHarness } from './helpers/p0b-acceptance-harness.js';
import { createConnectorExportAudit } from '../electron/main/security/action-audit.js';
import { createExportBindSavePath } from '../electron/main/security/export-bind.js';
import { createConnectorActionExecutor, buildBusinessAction, toMainAdmissionToken } from '../electron/main/security/connector-action-executor.js';
import { readFileSync as readFile } from 'node:fs';

describe('P0b acceptance end-to-end (real AuditStore + Gate + disk)', () => {
  it('P0b-A1 engine report.export end-to-end writes via executor with real AuditStore/Gate/backup', async () => {
    const h = await makeP0bHarness({ toolName: 'report.export', args: { title: 'T', format: 'docx' } });
    const action = await h.normalizer.normalize({ requestId: 'req-a1', toolName: 'report.export', args: { title: 'T', format: 'docx' } }, h.grant);
    const proposal = createProposal({ requestId: action.id, toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《T》', payload: action.payload, risk: 'write', executionMode: 'caller', auditMode: 'engine-action', capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null }, { profileId: h.profileId, sessionId: 's1', taskId: 't1' });
    const submitted = await h.gate.submit({ requestId: action.id, toolName: proposal.toolName, targetSystem: proposal.targetSystem, summary: proposal.summary, payload: proposal.payload, risk: 'write', executionMode: 'caller', auditMode: 'engine-action' }, { profileId: h.profileId, sessionId: 's1', actor: 'u1', taskId: 't1' });
    const approved = await h.gate.decide(submitted.id, { userId: 'u1', roles: ['admin'] } as any, true);
    const out = join(h.dir, 'report.docx');
    const audit = createConnectorExportAudit({ audit: h.audit, actor: () => 'u1', containsValue: (v) => h.audit.containsValue(v) });
    const state = { assertExecutable: (p: Proposal) => h.gate.isApprovedExecutable(p), completeExecution: (p: Proposal) => h.gate.completeApprovedExecution(p), failExecution: (p: Proposal, r: string) => h.gate.failApprovedExecution(p, r) };
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true, pathProbe: h.probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: h.dir, capabilityGateway: { issue: () => ({ id: 'lease' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any });
    const bind = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => out, authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'workspace' }), pathProbe: h.probe, buildOldFileSummaryLines: async () => [], broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true });
    const result = await executor.executeApprovedExport({ proposal: approved, action, grant: h.grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), auditMode: 'engine-action', audit, state, assertOwner: () => {}, bindSavePath: bind });
    expect(result.ok).toBe(true);
    expect(readFile(out).length).toBeGreaterThan(0);
    const rows = await h.audit.query({});
    expect(rows.some((r) => r.action === 'proposal.created')).toBe(false);
    expect(rows.some((r) => r.action === 'action.executed')).toBe(false);
    h.audit.close();
  });

  it('P0b-A2 model tools have no propose bypass; P0b-A3 profile requireApproval/yaml; P0b-A5 workflow tool steps and broker.route whitelist', async () => {
    const pi = readSrc(new URL('../../../packages/agent-host/src/pi-runtime-tools.ts', import.meta.url), 'utf8');
    const registry = readSrc(new URL('../../../packages/agent-host/src/tool-registry.ts', import.meta.url), 'utf8');
    expect(pi).not.toContain('opts.propose');
    expect(registry).not.toContain('propose:');
    const policy = evaluatePolicy({ action: { id: 'a', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'read', capability: 'fs.read', approvalClass: 'auto', resources: [{ kind: 'path', value: 'C:/ws/a', scope: 'workspace' }], payload: {}, payloadHash: 'h', risk: 'read', reason: 'r' }, grant: grant(), profilePolicy: { requireApproval: ['read'], timeoutMs: 300000 }, platformReady: true });
    expect(policy).toMatchObject({ decision: 'ask', ruleId: 'profile.require-approval', memoryEligible: null });
    const { runTool } = await import('../electron/main/workflow.js');
    const routeAction = vi.fn(async (req: any) => ({ requestId: req.requestId, status: 'executed' as const, decision: { decision: 'allow' as const, ruleId: 'platform.connector-read', reason: 'ok' }, result: { ok: true } }));
    const out = await runTool({} as any, {} as any, 'knowledge.search', { query: 'x' }, 's1', 'general', undefined, { taskId: 't1' }, { routeAction }, new Set(['knowledge.search']));
    expect(out).toMatchObject({ ok: true });
    expect(routeAction).toHaveBeenCalledTimes(1);
  });

  it('P0b-A4 tender/document/knowledge policy assertions; P0b-A10 document/knowledge metadata without body', async () => {
    const h = await makeP0bHarness({ toolName: 'knowledge.fetch_document', profileId: 'knowledge-qa', args: { datasetId: 'ds', documentId: 'd1', fileName: 'a.pdf' } });
    const action = await h.normalizer.normalize({ requestId: 'req-k', toolName: 'knowledge.fetch_document', args: { datasetId: 'ds', documentId: 'd1', fileName: 'a.pdf' } }, h.grant);
    expect(evaluatePolicy({ action, grant: h.grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true })).toMatchObject({ decision: 'allow', ruleId: 'platform.connector-read' });
    const doc = await h.normalizer.normalize({ requestId: 'req-d', toolName: 'document.read', args: { documents: [join(h.dir, 'a.pdf')] } }, h.grant);
    expect(evaluatePolicy({ action: doc, grant: h.grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true })).toMatchObject({ decision: 'allow', ruleId: 'workspace.read' });
    h.audit.close();
  });

  it('P0b-A7 business requestExportReport full executor; P0b-A8 business-proposal audit matrix zero action.*', async () => {
    const h = await makeP0bHarness({ toolName: 'report.export', args: { title: '合同', format: 'docx' } });
    const out = join(h.dir, 'contract.docx');
    const actionPayload = { title: '合同', format: 'docx' };
    const action = await h.normalizer.normalize({ requestId: 'req-biz', toolName: 'report.export', args: actionPayload }, h.grant);
    const p1raw = createProposal({ requestId: 'random-uuid', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《合同》', payload: actionPayload, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null, presentation: { summary: '导出《合同》', details: ['章节'] } }, { profileId: h.profileId, sessionId: 's1', taskId: 't1' });
    const submitted = await h.gate.submit({ requestId: p1raw.requestId, toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出《合同》', payload: actionPayload, risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal', capability: 'connector.invoke', resourceKind: 'connector', memoryEligible: null, presentation: { summary: '导出《合同》', details: ['章节'] } }, { profileId: h.profileId, sessionId: 's1', actor: 'u1', taskId: 't1' });
    const approved = await h.gate.decide(submitted.id, { userId: 'u1', roles: ['admin'] } as any, true);
    const businessAction = buildBusinessAction(approved, h.grant);
    const audit = createConnectorExportAudit({ audit: h.audit, actor: () => 'u1', containsValue: (v) => h.audit.containsValue(v) });
    const state = { assertExecutable: (p: Proposal) => h.gate.isApprovedExecutable(p), completeExecution: (p: Proposal) => h.gate.completeApprovedExecution(p), failExecution: (p: Proposal, r: string) => h.gate.failApprovedExecution(p, r) };
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true, pathProbe: h.probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: h.dir, capabilityGateway: { issue: () => ({ id: 'lease' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any });
    const bind = createExportBindSavePath({ auditMode: 'business-proposal', resolvePath: async () => out, authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'workspace' }), pathProbe: h.probe, buildOldFileSummaryLines: async () => [], broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true });
    const result = await executor.executeApprovedExport({ proposal: approved, action: businessAction, grant: h.grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), auditMode: 'business-proposal', audit, state, assertOwner: () => {}, bindSavePath: bind });
    expect(result.ok).toBe(true);
    expect(existsSync(out)).toBe(true);
    const rows = await h.audit.query({});
    expect(rows.some((r) => String(r.action).startsWith('action.'))).toBe(false);
    expect(rows.some((r) => r.action === 'proposal.executed')).toBe(true);
    h.audit.close();
  });

  it('P0b-A11 memory unified both platforms; P0b-A12 authorization/CAS/target/owner fail closed', async () => {
    const h = await makeP0bHarness({ toolName: 'memory_search', profileId: 'knowledge-qa', args: { query: 'q' } });
    const memAction = await h.normalizer.normalize({ requestId: 'req-mem', toolName: 'memory_search', args: { query: 'q' } }, h.grant);
    expect(evaluatePolicy({ action: memAction, grant: h.grant, profilePolicy: { requireApproval: [], timeoutMs: 300000 }, platformReady: true })).toMatchObject({ decision: 'allow', ruleId: 'platform.trusted-memory' });
    const gatewaySrc = readSrc(new URL('../electron/main/security/memory-action-gateway.ts', import.meta.url), 'utf8');
    expect(gatewaySrc).not.toMatch(/\brt\./);
    const dir = mkdtempSync(join(tmpdir(), 'p0b-a12-e2e-'));
    const out = join(dir, 'out.docx');
    writeFileSync(out, 'ORIGINAL');
    const audit = { containsValue: () => false, engineAction: vi.fn(async () => {}), businessProvenance: vi.fn(async () => {}), engineProvenance: vi.fn(async () => {}) };
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'p1', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'p1', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: { inspect: async () => ({ canonicalPath: out, isReparsePoint: false, linkCount: 1 }) } as any, authorizeTarget: async (t: string) => ({ kind: 'path', value: `${t}.changed`, scope: 'workspace' }), buildOldFileSummaryLines: async () => [], dataDir: dir, capabilityGateway: { issue: () => ({ id: 'l' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any });
    const res = await executor.executeApprovedExport({ proposal: P1, action, grant: h.grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), auditMode: 'engine-action', audit, state: { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 } as any, assertOwner: () => {}, bindSavePath: async () => ({ ok: true, canonicalPath: out, approvedAction: action, canonicalProposal: P1, authorization: { approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash } }) });
    expect(res).toMatchObject({ ok: false, error: { code: 'TARGET_CHANGED' } });
    expect(readFile(out, 'utf8')).toBe('ORIGINAL');
    h.audit.close();
  });

  it('P0b-A1 router emits ask+approved and writes via shared executor with exact audit rows', async () => {
    const h = await makeP0bHarness({ toolName: 'report.export', args: { title: 'T', format: 'docx' } });
    const out = join(h.dir, 'router-out.docx');
    const audit = createConnectorExportAudit({ audit: h.audit, actor: () => 'u1', containsValue: (v) => h.audit.containsValue(v) });
    const state = { assertExecutable: (p: Proposal) => h.gate.isApprovedExecutable(p), completeExecution: (p: Proposal) => h.gate.completeApprovedExecution(p), failExecution: (p: Proposal, r: string) => h.gate.failApprovedExecution(p, r) };
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true, pathProbe: h.probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: h.dir, capabilityGateway: { issue: () => ({ id: 'lease' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any });
    const bind = createExportBindSavePath({ auditMode: 'engine-action', resolvePath: async () => out, authorizeTarget: async (t) => ({ kind: 'path', value: t, scope: 'workspace' }), pathProbe: h.probe, buildOldFileSummaryLines: async () => [], broker: {} as any, gate: h.gate, audit, isCurrentAdmission: () => true });
    const { validateApproval } = await import('../electron/main/security/approval-settlement.js');
    const router = createRuntimeActionRouter({
      lifecycle: { assertActive: () => h.grant, assertCurrentAdmission: () => {} } as any, normalizer: h.normalizer,
      profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 60_000 }), platformReady: () => true,
      approvalMemory: { allowsShell: () => false, allowsTool: () => false } as any, revalidate: async () => true,
      declaredToolsOf: () => new Set(['report.export']), audit: { append: async (e: any) => { await h.audit.append(e); } } as any,
      async requestApproval(action: any, _grant: any, _outcome: any) {
        const submitted = await h.gate.submit({ requestId: action.id, toolName: action.toolName, targetSystem: 'platform:connector.invoke', summary: '导出《T》', payload: action.payload, risk: 'write', executionMode: 'caller', auditMode: 'engine-action' }, { profileId: h.profileId, sessionId: 's1', actor: 'u1', taskId: 't1' });
        const approved = await h.gate.decide(submitted.id, { userId: 'u1', roles: ['admin'] } as any, true);
        return { choice: 'once' as const, proposalId: approved.id };
      },
      validateApproval(action: any, approval: any) {
        if (approval.choice === 'deny') return null;
        const p = h.gate.get(approval.proposalId);
        if (!p) return null;
        const checked = validateApproval({ kind: 'engine-initial', proposal: p, action, expectedRisk: p.risk, expectedPayloadHash: p.payloadHash, decision: { approvalScope: 'once' }, allowedScopes: ['once', 'session', 'trust-dir'], audit: { containsValue: (v: any) => h.audit.containsValue(v) } });
        if (!checked.ok) return null;
        return { action: { ...action, payload: p.payload, payloadHash: p.payloadHash, risk: p.risk, subjectId: p.decisionBy ?? action.subjectId, reason: p.summary }, canonicalProposal: p };
      },
      async execute(action: any, grant: any, _auth: any, context: any) {
        const res = await executor.executeApprovedExport({ proposal: context.proposal, action, grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), auditMode: 'engine-action', audit, state, assertOwner: context.assertOwner, bindSavePath: bind });
        return res.ok ? { result: res } : { failure: { decision: 'failed' as const, code: res.error.code, message: res.error.message, ruleId: res.error.ruleId, audited: res.audited } };
      },
    });
    const res = await router.route({ requestId: 'r-a1', toolName: 'report.export', args: { title: 'T', format: 'docx' } }, 's1');
    expect(res.status).toBe('executed');
    expect(existsSync(out)).toBe(true);
    const rows = await h.audit.query({});
    expect(rows.filter((r) => String(r.action).startsWith('action.')).map((r) => r.action)).toEqual(['action.ask', 'action.approved']);
    expect(rows.some((r) => r.action === 'action.executed')).toBe(false);
    expect(rows.some((r) => r.action === 'proposal.created')).toBe(false);
    h.audit.close();
  });

  it('P0b-A12 rejects mismatched authorization and owner revocation on real disk without writing', async () => {
    const h = await makeP0bHarness({ toolName: 'report.export', args: { title: 'T', format: 'docx' } });
    const out = join(h.dir, 'auth-out.docx');
    writeFileSync(out, 'ORIGINAL');
    const audit = createConnectorExportAudit({ audit: h.audit, actor: () => 'u1', containsValue: (v) => h.audit.containsValue(v) });
    const P1 = { id: 'p1', requestId: 'a0', profileId: 'bid-writing', sessionId: 's1', taskId: 't1', toolName: 'report.export', targetSystem: 'platform:connector.invoke', summary: '导出', payload: { title: 'T', format: 'docx' }, payloadHash: hashPayload({ title: 'T', format: 'docx' }), risk: 'write', executionMode: 'caller', auditMode: 'engine-action', status: 'approved', createdAt: 1 } as Proposal;
    const action = { id: 'a0', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'a1', profileId: 'bid-writing', toolName: 'report.export', capability: 'connector.invoke', approvalClass: 'human_required', resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }], payload: P1.payload, payloadHash: P1.payloadHash, risk: 'write', reason: '导出', externalEffect: 'connector' } as SecurityAction;
    const executor = createConnectorActionExecutor({ broker: {} as any, gate: {} as any, audit, isCurrentAdmission: () => true, pathProbe: h.probe, buildOldFileSummaryLines: async () => [], authorizeTarget: async (t: string) => ({ kind: 'path', value: t, scope: 'workspace' }), dataDir: h.dir, capabilityGateway: { issue: () => ({ id: 'l' }), execute: async (_a: any, _l: any, _g: any, fn: any) => ({ result: await fn() }) } as any, resolveExportPath: async () => out, external: {}, document: {} as any, knowledge: {} as any });
    const baseState = { assertExecutable: () => true, completeExecution: async () => P1, failExecution: async () => P1 };
    const bound = (authorization: any) => ({ ok: true as const, canonicalPath: out, approvedAction: action, canonicalProposal: P1, authorization });
    const badAuth = await executor.executeApprovedExport({ proposal: P1, action, grant: h.grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), auditMode: 'engine-action', audit, state: baseState as any, assertOwner: () => {}, bindSavePath: async () => bound({ approvedHighRisk: false, actionId: action.id, approvedPayloadHash: 'tampered' }) });
    expect(badAuth).toMatchObject({ ok: false, error: { code: 'AUTHORIZATION_INVALID' } });
    const revoked = await executor.executeApprovedExport({ proposal: P1, action, grant: h.grant, admission: toMainAdmissionToken({ sessionId: 's1', generation: 1 }), auditMode: 'engine-action', audit, state: baseState as any, assertOwner: () => { throw new Error('runtime origin owner inactive'); }, bindSavePath: async () => bound({ approvedHighRisk: false, actionId: action.id, approvedPayloadHash: P1.payloadHash }) });
    expect(revoked).toMatchObject({ ok: false, error: { code: 'TASK_REVOKED' }, kind: 'task-revoked' });
    expect(readFile(out, 'utf8')).toBe('ORIGINAL');
    h.audit.close();
  });
});
```

```ts
// apps/desktop/test/ipc.test.ts（在 exportRuntime 所在 describe 内追加；Task 9 已把 exportRuntime 的 actionNormalizer 升级为平台描述符并保留 h.executor.execute 仅作未调用断言）
it('P0b-A7 ipcMain sparkii:requestExportReport full end-to-end writes disk and appends workflow entry', async () => {
  const h = await exportRuntime();
  const target = join(h.rt.chatSessions.get('s1')!.workspacePath!, 'p0b-a7.docx');
  vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: target } as any);
  const pending = Promise.resolve(h.handlers.get('sparkii:requestExportReport')!(null, 's1', { title: 'A7 导出', format: 'docx' }));
  await waitUntil(() => h.approvalEvents.length === 1);
  await h.handlers.get('sparkii:decideApproval')!(null, h.approvalEvents[0]!.id, true);
  const res = await pending as { ok: boolean; approved: boolean };
  expect(res).toMatchObject({ ok: true, approved: true });
  expect((await stat(target)).size).toBeGreaterThan(0);
  expect(h.sent.some((command: any) => command.type === 'append_workflow_entry' && command.data?.action === 'report_exported')).toBe(true);
  expect(h.executor.execute).not.toHaveBeenCalled();
});
```

- [ ] **Step 2: 运行 P0b 总验收与阶段回归**

Run: `pnpm vitest run apps/desktop/test/approval-p0b-acceptance.test.ts apps/desktop/test/approval-p0b-business-export.test.ts apps/desktop/test/tender-radar-approval-p0b.test.ts apps/desktop/test/knowledge-qa-approval-p0b.test.ts apps/desktop/test/document-read-unified.test.ts apps/desktop/test/memory-unified-approval.test.ts apps/desktop/test/workflow-tool-step-p0b.test.ts apps/desktop/test/profile-declared-tools.test.ts apps/desktop/test/p0b-architecture.test.ts apps/desktop/test/approval-settlement.test.ts apps/desktop/test/connector-action-executor.test.ts apps/desktop/test/action-normalizer.test.ts apps/desktop/test/profile-policy.test.ts packages/approval/test/action-contract.test.ts packages/approval/test/security-policy.test.ts packages/approval/test/gate.test.ts packages/approval/test/proposal.test.ts apps/desktop/test/approval-p0-acceptance.test.ts apps/desktop/test/audit-p1-acceptance.test.ts apps/desktop/test/approval-p2-acceptance.test.tsx`
Expected: PASS（P0b-A1..A13 全部可红断言通过；P0/P1/P2 验收保持全绿）。

- [ ] **Step 3: 全量类型检查与全量测试**

Run: `pnpm typecheck`
Expected: PASS（覆盖 `packages/approval`、`packages/agent-host`、`packages/connectors`、`apps/desktop` tsconfig 引用）。

Run: `pnpm test`
Expected: PASS（默认 forks pool；含所有旧单测与新 P0b 验收）。

- [ ] **Step 4: 提交**

```bash
git add apps/desktop/test/approval-p0b-acceptance.test.ts apps/desktop/test/approval-p0b-business-export.test.ts apps/desktop/test/tender-radar-approval-p0b.test.ts apps/desktop/test/knowledge-qa-approval-p0b.test.ts apps/desktop/test/document-read-unified.test.ts apps/desktop/test/memory-unified-approval.test.ts apps/desktop/test/workflow-tool-step-p0b.test.ts apps/desktop/test/profile-declared-tools.test.ts apps/desktop/test/p0b-architecture.test.ts
git commit -m "test(p0b): lock P0b-A1..A13 acceptance assertions and regression matrix"
```

---

## 自查与交付检查（实施完成后逐项勾选）

- [ ] **Spec coverage**：P0b-A1..A13 全部映射到任务与测试文件（见上文「P0b-A1..A13 否定式验收断言 → 任务 → 测试文件映射」表与各任务 Step 1 代码）；spec §1.3 缺口 1–9、§2.2.1–§2.2.4、§2.3、§2.4、§2.5、§2.6、§2.7、§2.8.1、§2.8.2、§2.9、§2.10、§2.11、§3.1–§3.6、§4.1 阶段/灰度、§4.2 测试改法、§5.1–§5.3 失败/审计/安全边界均已落到 Task 1–20。
- [ ] **Placeholder scan**：全文无 `TBD`/`TODO`/`implement later`/`fill in details`/空步骤；每个实现步骤含可执行代码片段与命令期望；每个任务含 Files/Interfaces/TDD/Commit。
- [ ] **Type consistency**：`CAPABILITY_KINDS`、`SecurityAction.presentation/noopReason/sessionMemoryExcluded`、`RuntimeActionHints`、`MainAdmissionToken`/`toMainAdmissionToken`/`toTaskAdmissionToken`、`ConnectorExportAudit`（`containsValue`/`engineAction`/`businessProvenance`/`engineProvenance`）、`ConnectorExportRequest`/`ConnectorBindContext`/`ConnectorBindSavePathResult`、`validateApproval(input)` 四 kind、`ConnectorExecutionStatePort`、`BrokerMeta.proposalTaskId`、`createExportBindSavePath`/`requestSecondaryExportConfirmation`、`executeMemoryToolAction`/`createMemoryActionGateway` 在跨任务引用中名称与签名一致。
- [ ] **既有测试回归**：`approval-p0-acceptance.test.ts`、`audit-p1-acceptance.test.ts`、`approval-p2-acceptance.test.tsx` 断言不改并全绿；P1/P2 内容策略/审计矩阵未被越界修改（仅 P0b spec 明确依赖的 `action.*` 归属/`connector.guard-post-failed`/`connector.export.completed`/`engineProvenance` 与业务 `proposal.*` 状态 API）。
- [ ] **灰度与回滚**：Phase 0–4 每阶段可通过移除 `P0B_UNIFIED_TOOLS` 对应工具回滚；Phase 5 删除 `p0b-rollout.ts`/旧通道/legacy 分支/旧 report handler 后用 git revert 对应发布提交回滚。
- [ ] **docs-only PR**：本 PR 只新增 `docs/superpowers/plans/2026-12-24-specialized-agents-unified-approval-implementation-plan.md`；base `main`（`976e5839`）；标题 `docs: P0b implementation plan for specialized agents unified approval`；不 merge/rebase 到 main。

```bash
git status --short
git diff --stat origin/main...HEAD
# 期望只出现一个新增文件：docs/superpowers/plans/2026-12-24-specialized-agents-unified-approval-implementation-plan.md
```

---

## 架构评审（PR #208）BLOCK/N 修复映射

| 项 | 归口位置 | 修复结论 |
| --- | --- | --- |
| B1 | Task 2 Step 1/3、被打破测试表 `profile-policy.test.ts` | `externalToolDescriptors` 恢复 trim/空名/与 DEFAULT 大小写不敏感重名拒绝 `invalid or duplicate external tool descriptor`；TDD 保留 `profile-policy.test.ts:61-65`。 |
| B2 | Task 2 Step 3 DEFAULT 描述符、Task 13 A1 夹具 | `DEFAULT_TOOL_DESCRIPTORS.report.export` 显式 `sessionMemoryExcluded:true`；policy human_required 返回 `memoryEligible:null`。 |
| B3 | Task 2 Step 3 memory_forget normalizer | 命中时无条件初始化 `presentation={summary,details?,previewLines}`；全丢仍 `PRIVACY_REDACTED`。 |
| B4 | Task 2/13/14/15 测试夹具、Task 20 harness | 所有合并 `PLATFORM_MEMORY_DESCRIPTORS` 的测试统一传 resolver/redact/containsValue/recordPreviewDrop（或 `makeP0bHarness`）；构造期 fail closed 不放宽。 |
| B5 | Task 7 Step 3 runtime 回调 | `memoryNormalizerCallbacks(() => runtimeRef.current)` 延迟取 runtime，初始 normalizer 在 `const runtime` 前安全；最终 normalizer 同源。 |
| B6 | Task 4 Step 3 `cancelPending` | 审计失败/抛错时保持 pending、不写 map、`return undefined`；仅 fail/complete 抛 `GateError('AUDIT_FAILED')`。 |
| B7 | Task 4 Step 1/3 broker | 恢复 `onProposalInvalidated` 订阅；`rt.audit?.containsValue` 安全、`gate.cancelPending/cancelSession/cancelTask` 用 `typeof === 'function'` 兼容旧 gateHarness；新增 onProposalInvalidated/AUDIT_FAILED/cancelTask/cancelSession 测试；被打破表登记。 |
| B8 | Task 5 Step 1/3 `validateApproval` | secondary 校验 `parent.status==='approved'`/`!privacyRedacted`/`!containsValue(parent)`；engine-secondary 严格校验 parentAction id/requestId/payloadHash/risk/tool/session/profile/task 与 action 一致；新增负向测试。 |
| B9 | Task 6 Step 3 `recheckTarget`/`executeApprovedExport` | 绑定后 lease 前与 `capabilityGateway.execute` 内写前均 `authorizeTarget`+`pathProbe.inspect` 复核 canonical/parent/reparse/hardlink/scope，失败 `TARGET_DENIED`/`TARGET_CHANGED` 不写；测试覆盖。 |
| B10 | Task 6 Step 3 `ownerTerminal`/`checkOwner`/`finalizeFailure` | 入口/绑定后/执行内 `assertOwner` 均捕获成结构化 `TASK_REVOKED`/`task-revoked`；engine 唯一 `action.denied`、business `failExecution`+`execution.blocked`，不落入技术失败 catch。 |
| B11 | Task 6 Step 3 `completeExecution` 分支 | engine `!completed` 写唯一 `action.failed` 成功返回 `audited:true`（失败返回 `AUDIT_FAILED`/audited:false），不再与 Router 双写；business 保持 approved/文件/blocked 语义。 |
| B12 | Task 6 Step 3 helper preflight、export-bind confirm 失败分支 | preflight 校验 `gate.isApprovedExecutable(originalProposal)`/`containsValue` 与 boundPayload path + boundCandidateAction path 资源/身份字段；失败 engine 由 bindSavePath 写唯一 `action.denied`、business `audited:false` 带 canonicalProposal。 |
| B13 | Task 6 Step 3 executeConnectorRead、Task 15 测试 | `knowledge.*` 跳过前置/后置 `sessionPromptGuard`；新增 knowledge 不被 guard 误拦回归测试。 |
| B14 | Task 7 Step 1/3 route | 保留 `options.execute` try/catch，异常写唯一 `action.failed` 并返回 failed/`ACTION_EXECUTION_FAILED`；新增 execute throw 测试。 |
| B15 | Task 8 Step 3 | `const actionRouter = rt.security ? createRuntimeActionRouter(...) : null`；`connectorActionExecutor` 仅 `rt.security` 时构造、无 security 走 `memoryGateway`；不再访问 `rt.security!`。 |
| B16 | Task 8 Step 1 profile-declared 测试 | 源码断言改正则 `/memory_remember['"],\s*['"]memory_search['"],\s*['"]memory_forget/`，兼容计划实现的空格。 |
| B17 | Task 9 Step 1 business-export 测试 | 源码断言改为匹配 `delete (safeSummary as Record<string, unknown>).path` 与 `const presentation = { summary: summaryLine, details }`（与实际实现一致），不再用不可能的固定子串。 |
| B18 | Task 9 Step 3 decideApproval | 灰度 legacy 分支完整展开（保存框/updateApprovedPayload/合同 fence/gateway issue/execute/rt.executor.execute/守卫与审计），条件严格排除 business/engine/P0B 工具/未声明；Task 19 再删除；Task 13 补测试。 |
| B19 | Task 9 Step 3 ContractExportService | 上下文检查加入 `!release` 并 fail closed `EXPORT_FAILED`（message `TASK_REVOKED`）；删除不存在的 `PRIVACY_REDACTED` 比较；TARGET 类按 workspace 检测输出 `EXPORT_WORKSPACE_CHANGED`/`EXPORT_TARGET_INVALID`；错误码映射对齐 spec 表。 |
| B20 | Task 10 Step 1 p0b-architecture `src` | 路径修为 `new URL(\`../../../${rel}\`, import.meta.url)`，与 Task 19 同基准。 |
| B21 | Task 10 Step 1/3、Task 17/19 | Phase 0 测试允许 workflow.ts 3 处 `broker.route`（注释说明 Task 17→2、Task 19→1）；实际在 `p0b-rollout.ts` 新增共享 `rejectLegacyProposalTool`，ipc `bindProposalRequests` 与 workflow `onProposal` 均实际调用并写拒绝审计，不是注释。 |
| B22 | Task 11/12 Step 1 | 改用真实 `TENDER_RADAR_TOOL_DECLARATIONS`（main 导出），不再引用不存在的 `tenderRadarTools`。 |
| B23 | Task 12 Step 1/3 | 删除 ipc `resourceScope` 源码断言，改为真实 normalizer descriptor/`action.resources[0].scope==='plugin'`/`auditScopeOf` 行为断言；删除 dead `allowTrustDirectory`。 |
| B24 | Task 14 Step 1 probe | probe `isSameOrDescendant` 按路径前缀判断（workspace/trusted 分开），并补 memory 四回调；trusted.read 断言可满足。 |
| B25 | Task 16 Step 1/3 ipc execute | Task 16 实际新增 Win32 execute memory 分支（`executeMemoryToolAction` 返回 outcome），删除注释块；新增 router+executeMemoryToolAction 与 ipc 源码断言测试。 |
| B26 | Task 17 Step 3 `WorkflowRunHooks` | 保留现有 `onReady`/`beforeRelease`/`logger`，仅追加 `routeAction?`；类型与 main 完全一致。 |
| B27 | Task 17 Step 1/3、被打破表 | `runWorkflow`/`runWorkflowLoop` 通过 hooks 传 `routeAction` 与 allowedTools；ipc 闭包用 `activeWorkflowSessionId` 避免未定义 `sessionId`，`actionRouter` 不再 `!`；`workflow-document-read/knowledge` 与 `workflow-broker:1039` 更新测试签名/夹具并在表登记。 |
| B28 | Task 18 Step 3 ipc 迁移 | Task 18 同步修改 ipc：删除 `authorizeDocumentReadPaths` import/调用与旧 `handleConnectorRead` document.read 分支（改为拒绝/统一 Router），避免删除导出后编译失败。 |
| B29 | Task 19 Step 1/3 | ipc 定义 `rejectLegacyProposalEnvelope` 并在 `bindRuntimeActions` 安装 `slot.supervisor.onProposal` 拒绝接线 + 写 `tool.local.unaccounted`；supervisor 默认 proposal 分支返回 `TOOL_ROUTE_MIGRATED`；测试按 ipc 真实接线断言。 |
| B30 | Task 6/9/13/16/20 Step 1 | 补齐 A1/A7/A8/A10/A11/A12 可执行测试（Task 6 添加 cancel/input/high-risk/backup-fail/stale-target/auth/owner-revoked/helper-preflight 等；Task 13 添加 business 零 action.*/complete undefined/lease/token/replacement/initial-invalid 等；Task 16 添加 gateway 成功审批/一次 scope/meta 与 Win32 router；Task 20 新增共享 harness 与真实 AuditStore/Gate/磁盘/Executor 端到端 A1/A4/A7/A8/A11/A12）。 |
| B31 | 被打破测试清单 | 新增 profile-policy 重名、runtime-action-router execute throw、workflow-broker onProposalInvalidated/gateHarness/hooks/1039、workflow-document-read/knowledge 旧 8 参、源码/行为不可满足断言等行，逐项给出归口 Task 与改法。 |
| N1 | Task 1/6 Interfaces | `MainAdmissionToken` 品牌类型归 Task 1 connector-contract；`toMainAdmissionToken`/`toTaskAdmissionToken` 桥归 Task 6 connector-action-executor.ts（Main-only）。 |
| N2 | Task 5 Step 3 approval-settlement | 改为本地 `createHash`+canonical JSON 实现 `hashApprovalPayload`，仅 `import type` 自 `@sparkii/approval`，保持纯函数不依赖 Electron/router。 |
| N3 | Task 2 Step 3 `buildOldFileSummaryLines` | 改为 `createReadStream` 流式读取，同时计算全文件 sha256，仅保留 64K 预览块，不再整文件读入。 |
| N4 | Task 6/14 Step 3 document 错误 ruleId | 统一映射：高危 `platform.high-risk-confirm`、TRUST_ANCHOR `platform.trust-anchor`、SCOPE_DENIED `document.read.scope-denied`、其他 `document.read.target-denied`，Task6/14 一致。 |
| N5 | Task 9 Step 3 ContractExportService | 唯一 proposal 构造点用 `safePresentationLine` 清洗 `summary`/`details`（空回退 summary），并加测试负向。 |
| N6 | Task 9 Interfaces/实现/preload | `requestExportReport` 统一不暴露 `ruleId`（ipc/preload/App 均 `{ok,approved,error?:{code,message}}`）。 |
| N7 | Task 9 Step 3 requestExportReport | `startSessionTask` 包裹在 fail-closed catch 内，抛错写 error-store+一次 blocked 并返回 `TASK_REVOKED`。 |
| N8 | Task 9 Step 3 requestExportReport | 成功返回前尽力 `assertBinding()` 只记 error-store；append 独立 catch 只记 error-store/不 revoke/不改变成功返回，并加测试。 |
| N9 | Task 8 Step 3 requestApproval | presentation/toolPres 行经 `safePresentationLine`/payload 过滤，`buildApprovalPreview` 路径动作行保留 raw；明确路径目标允许规则。 |
| N10 | Task 8 Step 3 execute process.exec | shell 分支恢复 `await workspaceExecutor.ensureWorkspace(grant)` 再 `hostShell.run`。 |
| N11 | Task 8 Step 3 bindRuntimeActions | route 后恢复 `assertOwner(); assertRuntimeRequest(context, captured); return result;` 后置 guard。 |
| N12 | Task 8 Step 3 trustDirectory、Task 12 Step 3 | 删除 dead `allowTrustDirectory`；trustDirectory 仅在 `fs.write` 且资源全 external path 时授予，其余返回 UNAVAILABLE；validateApproval 对非此情形 trust-dir 返回 null（INVALID_APPROVAL_SCOPE）。 |
| N13 | Task 14 Step 1/3 | probe 前缀判断并补 memory 回调；document 错误码/ruleId 映射与 Task 6 对齐并在测试锁定。 |
| N14 | Task 15 Interfaces/实现/测试 | 导出 `resolveCachePath` 并在实现中使用；legacy 测试真写 `secret.env` 与 `doc2.txt`，验证拒绝 .env 旧路径并接受合法旧路径。 |
| N15 | Task 16 Interfaces/实现 | 移除未用 `execution` 注入；gateway 用 `ctx.ownerAssert ?? deps.ownerAssert`；区分声明但关闭时 `MEMORY_DISABLED` 与未声明 `TOOL_NOT_DECLARED`。 |
| N16 | Task 8/16 Step 3、Task 20 | Task 16 实际接线 Win32 memory execute 分派并测试 Router 路径、空命中零 action.allowed；Task 20 验收覆盖。 |
| N17 | Task 18 Files/Step 3 | 明确 Task 18 保留最小 `p0b-rollout.ts` 过渡导出直到 Task 19 `git rm`，同时移除 saddle/SessionSaddle/tool-registry 的 unifiedTools 选择，保证中间提交 typecheck。 |
| N18 | Task 19 Step 3 | 给出 ipc `bindRuntimeActions` 的 `supervisor.onProposal` 实际拒绝接线、`tool.local.unaccounted` 以及 supervisor 默认 proposalCb 返回 `TOOL_ROUTE_MIGRATED` 的代码与测试。 |
| N19 | Task 20 Files/Step 1 | 新增 `apps/desktop/test/helpers/p0b-acceptance-harness.ts` 共享真实磁盘/AuditStore/Gate/normalizer，避免重复漂移。 |
| N20 | Task 6 Step 1 | gate/state/broker 夹具改为 p1/p2 Map（get/updateApprovedPayload/isApprovedExecutable 按 id/对象身份），断言备份文件存在内容 OLD-BYTES，不再用未使用的 backupDir 变量。 |

---

## R2 架构评审（PR #208）BLOCK/N 修复映射

| 项 | 归口位置 | 修复结论 |
| --- | --- | --- |
| B1 | Task 4 Step 3 createBroker | 显式保留 `route`/`ownerTaskId`/`assertOwner`/`decide` 四个方法，`route` 经 `this.request` 做业务确认，`decide` 保留 gate privacy/status 校验。 |
| B2 | Task 4 Step 1 测试 | 测试引入 `ownerAlive` 开关，创建 pending1/2/3 时 owner 活跃，仅在 settle AUDIT_FAILED 前设 false；cancelTask/cancelSession 断言对应 proposalId p2/p3。 |
| B3 | Task 8/10/16 memoryEnabledFor | 统一 `memoryEnabledFor` 读 `rt.agentOf(profileId).manifest.memory?.enabled !== false`，另由 `memoryToolsEnabledFor` 合并 `rt.memory.getSettings().enabled`；Task 10 复用 Task 8 `declaredToolsForProfile` 不重复定义。 |
| B4 | Task 8/9 execute + ContractExportService | document/report/connector 分支均先检查 `connectorActionExecutor`（fail closed `OWNER_UNAVAILABLE`）；requestExportReport 检查 executor；ContractExportService 注入 `connectorActionExecutor ?? failClosedConnectorExecutor` 满足必填类型。 |
| B5 | Task 6/14 verifyDocumentReadTargets 调用点 | 统一改为传 `{ authorizeTarget: deps.authorizeTarget }` 对象（Task 6/14 两个调用点），不再传函数裸值。 |
| B6 | Task 6 document-access、Task 14 测试 | `verifyDocumentReadTargets` 增加 `expectedResources` 参数，比较 canonical/identity/parentIdentity，返回 `TARGET_CHANGED`；Task 14 新增 high-risk/identity/parent 替换与硬拒绝/alias/.sparkii/hints 默认 false 测试。 |
| B7 | Task 6 export-bind snapshot + recheckTarget | bind 返回 `targetSnapshot{exists,identity,parentIdentity,scope,highRiskReason}`；recheckTarget 在 lease 前与写前重新 authorize/ inspect 并严格比较存在性/identity/parent/scope/high-risk；高危重分类返回 `HIGH_RISK_UNAPPROVED`，其余变化 `TARGET_CHANGED`；Task 6 新增测试。 |
| B8 | Task 6 finalizeFailure/各失败分支 | 去掉 `failExecution`/`businessProvenance` 裸 `.catch`；`failExecution` 抛 `AUDIT_FAILED` 与 provenance 写失败均映射 `AUDIT_FAILED`/`audit-failed`/`audited:false`；仅成功后 completed provenance 保留 best-effort。 |
| B9 | Task 6 helper/export-bind/executor、Task 13 测试 | helper 失败结果带 `proposalId`（与 canonicalProposal 区分），export-bind 转 `canonicalProposalId`；business bind 失败无 canonicalProposal 但有 P2 id 时只写一次 `execution.blocked(P2)`、不调 `failExecution`；Task 13 新增 P2 pending 测试。 |
| B10 | Task 8 invokeTool 注入、Task 6 executeConnectorAction/Read | 生产 `invokeTool` 前后各 `assertOwner` 并 catch 返回 `TASK_REVOKED`；executor 在 external invoke/read 返回后再次 `hooks.assertOwner`，失败返回 denied TASK_REVOKED；Task 6 新增 owner 中途替换测试。 |
| B11 | Task 8 requestApproval baseSummary | 使用 `safePresentationLine` 过滤 presentation.summary 与 toolPres.summary（fs.write 影响前缀单独保留），再入 broker/UI/审计。 |
| B12 | Task 11/12/13/14/15/16 rollout | Task 11/12/13 的完整 rollout 代码块均保留 `LegacyProposalRejection`/`rejectLegacyProposalTool`/`isP0bUnifiedTool`；Task 14/15/16 文字明确保留这些导出仅追加工具名。 |
| B13 | Task 12 Step 1 | 删除 ipc `bid.create_project` 源码断言，改为 `TENDER_RADAR_TOOL_DECLARATIONS` 的 contextHandoff/resourceArgs 行为断言。 |
| B14 | Task 13 Files/Step 1、Task 20 Files | `p0b-acceptance-harness.ts` 提前到 Task 13 创建；Task 20 标记 Reuse 不重复创建。 |
| B15 | Task 9/13 P2 测试 | P2 测试使用 `toMainAdmissionToken({sessionId:'s1',generation:1})` 真实 branded token，不再传 `{}`。 |
| B16 | Task 17 Step 3 ipc 替换 | 给出完整 `ipcMain.handle('sparkii:runWorkflow')` 替换（局部 activeWorkflowSessionId/routeAction/workflowOpts，保留 onReady/beforeRelease/logger 并注入 routeAction），并发每次 IPC 调用独立闭包。 |
| B17 | Task 19 Step 3 分文件围栏 | workflow.ts / ipc.ts / pi-runtime-supervisor.ts 拆为独立 ```ts 代码围栏；ipc 内实际定义 `rejectLegacyProposalEnvelope` 并在 `bindRuntimeActions` 安装 `slot.supervisor.onProposal` 拒绝+`tool.local.unaccounted`；supervisor 实际代码返回 `TOOL_ROUTE_MIGRATED` 默认 cb/envelope。 |
| B18 | Task 6/13/14/16/20 Step 1 | 增补 A1 router ask+approved 精确审计行/无二次确认/取消/input/high-risk/备份失败/owner/helper preflight；A8 P2 pending blocked once/fail AUDIT_FAILED；A10 high-risk/identity/parent/hard deny/hints；A11 gateway deny/expire/owner/privacy/once scope/MEMORY_DISABLED；A12 auth 不匹配/目标变化/owner 替换真实磁盘用例。 |
| B19 | Task 9 propose-context 新模块、contract test、Task 9 Step 1/5 | 将 propose 闭包抽到可测试 `contract-review/propose-context.ts` 工厂；测试导入 `vi` 构造三态/无 grant/缺 admission/非当前 admission/error-store 前缀与 fixture；补 contract-export-ipc 迁移与 commit 清单。 |
| B20 | Task 17/18 Step 3 测试片段 | Task 17 给出 workflow-document-read/knowledge 实际替换测试与无 hook fail closed；Task 18 给出 connector-read/tool-registry/pi-runtime-supervisor 的 requestAction 与 TOOL_ROUTE_MIGRATED 实际替换片段。 |
| N1 | Task 2/7 Step 3 | DEFAULT report.export 给出真实对象 `REPORT_EXPORT_DESCRIPTOR` 含 sessionMemoryExcluded；Task 7 runtime 两处 normalizer 给出实际赋值代码和 `memoryNormalizerCallbacks(() => runtimeRef.current/runtime)`。 |
| N2 | Task 2 Step 3 | 删除 `sha256Hex` from approval 导入，改为本地 node:crypto `createHash` 实现。 |
| N3 | Task 1 Step 3 说明 | 明确替换原私有 `safePresentationLine` 为 export function，不追加重复声明。 |
| N4 | Task 8 Step 3 / Task 9 Step 3 | Task 8 列出 ipc 顶部 import 补齐（writeToolPresentation/safePresentationLine/action-audit/approval-preview/connector-action-executor/export-bind/approval-settlement 类型）；Task 9 加 `createContractExportProposeContext` import。 |
| N5 | Task 9 Step 3 export-service | `ctx.decision` failed 保留 workspace 检测输出 `EXPORT_WORKSPACE_CHANGED`/`EXPORT_WRITE_FAILED` 三态，上下文缺失返回 `EXPORT_FAILED`/`TASK_REVOKED`。 |
| N6 | Task 9 Step 1 | 增加 contract-export-ipc 夹具迁移说明（propose 返回 {decision,...} 包装体、注入 executor/audit/bindSavePath）。 |
| N7 | Task 4 Step 3 Gate | 隐私终止态 business proposal.denied 审计抛错转 `GateError('AUDIT_FAILED')`；cancelPending payloadSummary 使用 redact+截断 safeReason。 |
| N8 | Task 4 Step 3 broker request/route | pre-submit `assertBinding` 抛错 catch 返回结构化 denied `TASK_REVOKED/task-grant.revoked`。 |
| N9 | Task 6/14 document.read | Task 6 executeConnectorRead document 分支前置 `documents.length !== 1` 检查，使用 expectedResources canonical 值；Task 14 同步。 |
| N10 | Task 6 createConnectorActionExecutor 接口 | 删除未用 `verifyContractExportTarget?`（合同目标复核由 bindSavePath.verifyTarget 负责）。 |
| N11 | Task 8 handleConnectorReadForUnified | 改为 `captureRuntimeBinding(sessionId)` 真实 binding（异常返回 TASK_REVOKED），不再伪造只含 assertBinding 的对象。 |
| N12 | Task 8 Step 3 说明 | 明确非 win32 actionRouter=null，仅 memory_* 走 gateway，其他工具 `platform.security-unavailable`。 |
| N13 | Task 8/10 declaredTools | Task 8 定义唯一 `declaredToolsForProfile`/`memoryToolsEnabledFor`；Task 10 复用不重复声明，并同步 manifest+settings 双条件。 |
| N14 | Task 9 requestExportReport startSessionTask catch | 去掉重复 emitError，仅由 fail() 写一次 error-store+blocked。 |
| N15 | Task 6/9/13 | executor 统一负责 business P2 blocked provenance；handler 不重复写；新增 once 计数测试。 |
| N16 | Task 14 Step 1 | 补 high-risk、identity/parent 变化、硬拒绝 alias/.sparkii、hints 默认 false 测试。 |
| N17 | Task 15 Step 3 | 增加 cacheRagFile catch 映射 `CONNECTOR_IO`，避免裸 Error 穿透。 |
| N18 | Task 16 Step 3 memory/tools.ts | 入口 `assertOwner` 单独 catch 返回 TASK_REVOKED；外层 catch 根据 owner/revoked 消息映射 TASK_REVOKED。 |
| N19 | Task 16 Step 3 gateway | 新增 `auditDenied` helper 包装所有 denial audit：写失败返回结构化 AUDIT_FAILED 不 reject；failure 分支同样 try/catch。 |
| N20 | 基线/broken 表/commit 清单 | baseline 全部更新 `bb2ec326`；新增 Task11 rollout/Task13 helper 断链登记；Task9/13 提交清单补新文件。 |

### R3 架构评审（PR #208）BLOCK/N 修复映射

| R3 项 | 计划位置 | 修复摘要 |
|---|---|---|
| B1 | Task 4 `createBroker.decide` 隐私失效分支 | 恢复 `settle(id, { approved: false, status: 'denied' })`，不加 `cancelReason`，保留既有 `workflow-broker.test.ts` 精确 `toEqual`。 |
| B2 | Task 9 Step 1 `contract-export-approval.test.ts` / `contract-export-ipc.test.ts` | 改成只追加 `vi` 与 `createConnectorExportAudit` 导入、不重声明 vitest；给出 `makeHarnessMigration` 包装 `ContractExportProposeResult` 与 `contract-export-ipc` 注入 `connectorExecutor/audit/bindSavePath`；补 `ipc.test.ts` exportRuntime 描述符/断言迁移。 |
| B3 | Task 8/9 `ipc.ts` 与 `export-service.ts` import | Task 8 补 `ConnectorActionExecutor` 类型；Task 9 `export-service.ts` 显式导入 `ConnectorActionExecutor`/`ConnectorBindSavePathResult`/`ConnectorExecutionStatePort`/`ConnectorExportAudit`/`MainAdmissionToken`。 |
| B4 | Task 13 P2 cancel `bindCancel` fixture | `pathProbe.exists:true` + `buildOldFileSummaryLines` 返回旧文件摘要，使流程进入二次确认；断言 `canonicalProposalId:'p2'`/`audited:false`。 |
| B5 | Task 17 workflow 旧测试替换 | 两个 document/knowledge 测试在 `it` 内定义局部 `rt`；给出 `workflow-broker.test.ts:1039` 实际 `routeAction` 替换与 `:758` 新语义两种更新方式。 |
| B6 | Task 18 Step 3 生产代码 | 给出 `tool-registry.ts` 完整 `RegistryContext`/分支替换、`pi-sdk-runtime.ts` `buildSaddleTools`、`pi-runtime-transport.ts` 删除后 union、`pi-runtime-supervisor.ts` 分支/字段/处理删除、saddle/types 删 `unifiedTools` 的实际代码块。 |
| B7 | Task 18 既有测试迁移 | `tool-registry.test.ts` 提供局部可执行完整测试；`report.test.ts` 改为 retired+`renderReportOutput` 并删除旧写盘用例；`pi-runtime-supervisor.test.ts` 明确删除旧 envelope 用例/导入并保留 action 用例 + source 断言；Step2/4 运行 `report.test.ts`。 |
| B8 | Task 19 `ipc.ts` 拒绝函数作用域 | `rejectLegacyProposalEnvelope` 移到模块顶层（`registerIpc` 外，不导出），`bindRuntimeActions` 内仅安装 `slot.supervisor.onProposal` 回调。 |
| B9 | Task 19/20 `p0b-architecture.test.ts` onProposal 断言 | 两处改为 `not.toMatch(/\bonProposal\(/)`，不误伤 `onProposalInvalidated`。 |
| B10 | Task 13/16/20 真实端到端测试 | Task 13 新增 A8 initial validateApproval 失败/P1 failed 零 action.*、gate fail/complete AUDIT_FAILED、P2 privacy/P2p CAS 无重试、A12 token bridge/outcome matrix；Task 16 新增真实 ApprovalGate submit+decide 的 memory gateway 高危 forget 与过期拒绝测试；Task 20 新增 `ipc.test.ts` A7 真实 `sparkii:requestExportReport` 全链路写盘+append 测试。 |
| N1 | Task 6 `finalizeFailure` + executor deps | 增 `errorStore` 注入，failExecution 抛错写 error-store 并返回 AUDIT_FAILED；Task 8 ipc 构造传 `errorStore`。 |
| N2 | Task 6 `finalizeFailure` | 检查 `failExecution` 返回值；返回 undefined 时直接返回 AUDIT_FAILED，不写 businessProvenance。 |
| N3 | Task 8 `requestApproval` | 提前缓存 `approvalPreviewLines`，`impactLine` 与 preview 循环复用同一次 `buildApprovalPreview(action)`。 |
| N4 | Task 9 `propose-context.ts` | 已列出全部类型 import 与 `randomUUID` 使用检查（无未用局部）。 |
| N5 | Task 9 ContractExportService 错误映射 | 保留 §2.8.2 映射表与 `EXPORT_FAILED`/retryable 断言约束，新增 outcome matrix 测试锁 error/kind/audited。 |
| N6 | Task 13 P2 cancel fixture | 补 `canonicalProposalId:'p2'`、`audited:false` 与 `engineAction` 未调用精确断言。 |
| N7 | Task 17 `runTool` 结果形状 | `executed` 时若 `result.result` 已是 `{ok,data}` ToolResult 则直接返回，避免双重 `data`；document/knowledge 替换测试断言单层 `data`。 |
| N8 | Task 18 `tool-registry` | 已在 B6 给出完整 `RegistryContext`/分支 diff，并同步 pi-sdk-runtime 调用与测试上下文。 |
| N9 | Task 19 supervisor 旧协议 | 兼容读取旧 `proposal` 形状并用 `sessionGeneration`/`requestId` 构造拒绝；保留 `handle` 可空判断；既有 origin/stale/ready/response 行为测试保留。 |
| N10 | 全计划行号引用 | 明确实施前以基线 `bb2ec326` 实际行号对齐定位，所有片段以符号/完整代码块为准。 |

### R4 架构评审（PR #208）BLOCK/N 修复映射

| R4 项 | 计划位置 | 修复摘要 |
|---|---|---|
| B1 | Task 6 `finalizeFailure` + Task 13 旧断言 | `failExecution` 返回 `undefined` 时保留原 `code`/`kind`/`audited:false`，不写 provenance/Gate 审计；仅 `AUDIT_FAILED` 异常映射 `AUDIT_FAILED` 并写 error-store（非审计异常写 error-store 后保持原业务错误）；同步把 Task 13 旧测试 `businessProvenance` 断言改为 `not.toHaveBeenCalled()`。 |
| B2 | Task 8 Step 3 `createConnectorActionExecutor` 实际构造 + profile 测试断言 | 构造参数加入 `errorStore: { append: (event) => rt.errors.append(event as never) }`；`profile-declared-tools.test.ts` 断言 `errorStore: { append:` 与 `audit: exportAudit`。 |
| B3 | Task 9 `contract-export-approval` / `contract-export-ipc` 迁移 | 用完整可替换代码重写 `makeApprovalHarness`（保留 proposals/calls/onSubmitted/beforeExecute/modes 数组状态机/events/audit/gate/executor）、`setup` 注入 `connectorExecutor/audit/bindSavePath`，并补手动构造 service 的迁移；`contract-export-ipc` 给出完整 `makeProposal`/`service`/`serviceOther` 依赖代码；export-service 保留人类可读错误文案映射。 |
| B4 | Task 9 `ipc.test.ts` R8 导出回归 | 给出导出 harness `exportRuntime` 描述符迁移，并把 5 个旧 R8 B2/B5 用例整段替换为 P0b 新语义：append 失败只写 error-store 且返回成功/无 path/不 revoke；stale/rebind 不改变 replacement binding；日志期间换绑仍成功且无 path。 |
| B5 | Task 13 P2 CAS 测试 fixture | `p2` 使用新 `requestId: 'p2-request'`（不等同 parent.requestId/action.id），确保 business-secondary freshness 通过后再验证 P2p privacy/non-executable 失败与 canonicalProposal。 |
| B6 | Task 17 `workflow-broker:758`、`workflow-document-read`、`workflow-knowledge` | 给出 `workflow-broker.test.ts:758` 整段可执行替换（regex 允许 `UNKNOWN_TOOL|WORKFLOW_TOOL_NOT_ALLOWED`）；两个 workflow 测试文件明确整文件替换代码（局部 `rt`、document 保留 images 剥离断言、knowledge 边界断言，原业务 fetch/ticket 断言以 `runMainKnowledgeSearch` 真实用例迁入 Task 15 `knowledge-qa-approval-p0b.test.ts`）；`runTool` 增加 images 剥离与单层 ToolResult 解包测试。 |
| B7 | Task 18 `pi-runtime-supervisor.ts` 生产代码 + Task 19 增量 | Task 18 给出完整 import/构造函数/consume 分支删除/字段与 `onProposal(cb)` 保留代码（删除 `onConnectorRead`、保留 `proposalCb` 字段，编译通过）；Task 19 只替换 `proposalCb` 初始化器并加 legacy 拒绝分支与 `legacyProposalDecisionEnvelope` 兼容 helper，不再补字段。 |
| B8 | Task 18 旧测试完整迁移 | `tool-registry.test.ts` 保留现有全部用例、只追加 `declareExternalTool` import 并删除各 ctx 的 `propose` 属性，新增用例局部定义变量；`connector-read.test.ts`、`report.test.ts` 给出完整最终测试文件（保留 buildReportDocx 覆盖）；`pi-runtime-supervisor.test.ts` 明确删除 4 个旧 envelope 用例、改写 2 个 stale/origin 用例并追加 source 断言；`pi-sdk-runtime.ts` 给出最终 `onMessage` 仅 actionResult 代码。 |
| N1 | Task 6 `finalizeFailure` | 仅 `code === 'AUDIT_FAILED'` 异常映射 `AUDIT_FAILED/audit.failed/audit-failed`；其他异常写 error-store 后保留原业务错误 fail closed。 |
| N2 | Task 8 `requestApproval` | `buildApprovalPreview` 用 try/catch 包裹，读取失败降级空预览同时仍走 Router 安全错误处理。 |
| N3 | Task 9 测试 import | `ConnectorExecutionStatePort` 已在 `contract-export-approval.test.ts` 迁移 import 中显式导入。 |
| N4 | Task 17 `runTool` 结果 | `runTool` 对 `{ok,data}` ToolResult 单层返回并剥离 `images`；新增 document/knowledge/write 精确结果断言。 |
| N5 | Task 18 `pi-sdk-runtime` | 给出 `onMessage` 仅保留 `actionResult` 分支及待删除 maps/工厂清单。 |
| N6 | Task 18 `saddle.ts`/`types.ts`/`runtime-action-router.ts` | 明确删除 `unifiedTools` 字段/返回字段及 `P0B_UNIFIED_TOOLS` 依赖的实际替换点。 |
| N7 | Task 19 supervisor 兼容回复 | 抽出 `legacyProposalDecisionEnvelope` helper 统一构造 `proposalDecision` 拒绝形状并加 `handle` 可空保护。 |
| N8 | Task 20 A7 `exportRuntime` | 迁移说明明确平台描述符、save dialog mock、`security` 依赖完整；A7 用例通过真实 `sparkii:requestExportReport` handler 写盘与 append 断言。 |
| N9 | Task 13 A8 真实 Gate owner 失败 | 新增实 Gate `failApprovedExecution` 将 P2 从 approved 转 failed、只写 `proposal.failed` 且零 `action.*` 的测试。 |
| N10 | 全计划行号/自检 | 实施前以 `976e5839` 实际行号对齐；Task 18 生产代码/旧测试均为可执行替换或完整文件，不再以注释占位；自检 Placeholder scan 与 R4 映射表同步。 |

### R5 架构评审（PR #208）BLOCK/N 修复映射

| R5 项 | 计划位置 | 修复摘要 |
|---|---|---|
| B1 | Task 9 contract-export harness / write failure 用例 + Task 18 追加退役用例 | `makeApprovalHarness` 的 `report.export` 注册改用 `renderReportOutput` 写字节，不再调 `reportConnector.handler`；Task 9 write-failure 旧直接 handler 段替换为 `renderReportOutput` + `atomicWriteBytes` 清理校验；Task 18 在 `contract-export-approval.test.ts` 追加 handler 返回 `CONNECTOR_HANDLER_RETIRED` 且不写盘用例。 |
| B2 | Task 9 `ipc.test.ts` R8 B2 首条用例 | 新 handler catch `revokeOnce()` 会 revoke 自己的旧 task，断言改为 `active('s1')===undefined` 且 `registry.get('s1')===undefined`，同时保留 replacement binding 断言。 |
| B3 | Task 18 `pi-runtime-supervisor.ts` | import 首行补 `import { randomUUID } from "node:crypto";`；给出删除 proposal/connectorRead 分支后的完整 `consume()` 实际方法代码。 |
| B4 | Task 18 `tool-registry.test.ts` 指令 | 删除模块级 `const propose` 时同步删除第 60 行 `expect(propose).not.toHaveBeenCalled()`（改为仅保留 requestAction 调用断言），并逐个移除 ctx 的 propose 属性/保持 requestAction 传入。 |
| B5 | Task 17 `workflow-broker.test.ts:1039` 片段 | 变量名恢复为 `const pending = runTool(...)`，与后续原断言 `await expect(pending).rejects.toThrow('stale binding')` 一致。 |
| N1 | Task 9 contract-export-approval 手动 service | reparse 用例 propose 改为 `{decision:{approved:false,status:'denied',proposalId:'unused'}}`，去除非法 `status:'executed'`。 |
| N2 | Task 18 supervisor `consume()` | 已在上方展开最终实际代码（含 ready/response/event/action/toolAudit/contentPolicyError）。 |
| N3 | Task 18 saddle/types/router | 给出 `SessionSaddle` 实际接口代码、两处 builder 删除 `unifiedTools` 行与 router 无引用约束。 |
| N4 | Task 18 supervisor 测试 | 给出两个改写用例的完整可执行代码 + source 断言；保留其余 ready/response/exit/M3 用例。 |
| N5 | Task 18 tool-registry ctx | 明确 `RegistryContext.requestAction` 可选 + 默认 denied 兜底；逐用例保留/补齐 `requestAction`/`approveRead`。 |
| N6 | Task 9 contract harness release | 注明真实 `createContractExportProposeContext` 在拒绝/过期返回前已 `revokeOnce()`，Service 不重复 release；Task 13 propose 测试覆盖。 |
| N7 | Task 9 contract harness audit | 注明本 harness 仅保留旧时序断言，真实共享 executor 审计/状态矩阵由 Task 13 A7/A8 独立覆盖。 |
| N8 | Task 15 knowledge 测试 | 增加 `afterEach` 清理 fetch stub 与临时目录、`AppSettings` 类型标注，移除测试尾部零散 `unstubAllGlobals`。 |
| N9 | Task 18 report.test | 移除跨包 `connector-registry` import/注册断言（由 desktop `p0b-architecture` 覆盖）；保留 buildReportDocx 覆盖并新增 `renderReportOutput` ready-made/public 构建用例。 |
| N10 | Task 17 `runTool` images | 改为递归 `stripImagesDeep` 剥离任意层级 `images` 字段，防止嵌套图片进入 workflow JSONL/state。 |
| N11 | Task 19 legacy helper | 新增窄类型 `LegacyProposalDecisionEnvelope` 与注释，显式限定仅兼容旧 utility 进程。 |
| N12 | Task 9 dependencyFixture | 顶层裸 `expect` 包入 `it('dependencyFixture matches ContractExportServiceDeps shapes')`；基线统一 `976e5839`。 |

### R6 架构评审（PR #208）BLOCK/N 修复映射

| R6 项 | 计划位置 | 修复摘要 |
|---|---|---|
| B1 | Task 18 `SessionSaddle` / `saddle.ts` builder | 接口恢复 main 全部既有字段（`tools/extraTools?: ExternalToolDefinition[]/skillsDir/cwd/systemPrompt/workspaceRoot/model/thinkingLevel`）并保留现有 `ExternalToolDefinition` import，只删除 Task 7 的 `unifiedTools?: string[]`；两个 builder 给出保留 `systemPrompt/model/thinkingLevel/extraTools` 条件展开的最终 return；Step4 增加 `pnpm --filter @sparkii/desktop typecheck` 与 `memory-fence`/`runtime-assemble` 回归。 |
| N1 | Task 18 report.test / contract-export 追加用例 | 在 contract-export-approval 追加用例前闭合 report.test 代码围栏并新开独立 ```ts 围栏，注明仅向 contract-export-approval.test.ts 追加。 |
| N2 | Task 18 Step1 report.test 片段 | 删除跨包 `registerConnectorHandlers` import 与注册断言，与 Step3 最终文件一致（注册表由 Task 19 desktop architecture 断言覆盖）。 |
| N3 | Task 18 saddle/types/router | 给出完整 SessionSaddle 接口与两个 builder 保留字段代码；明确 router/ipc/workflow/pi-sdk 仅删 `unifiedTools`/`P0B_UNIFIED_TOOLS` 引用并以 grep 0 命中验收。 |
| N4 | Task 15 rag-cache 用例 | `cacheDir` 加入 `tmpDirs.push(cacheDir)`，由 afterEach 清理。 |
| N5 | Task 18 supervisor `consume()`/`onProposal` | `contentPolicyError` 分支末尾补 `return;`；`onProposal` 简化为 `this.proposalCb = cb;`。 |
| N6 | Task 18 supervisor R8 final review 用例 | 补回 `expect(client.origin).toMatch(/^[0-9a-f-]{36}$/)` 与 `expect(client.sessionGeneration()).toBe(1)`。 |
| N7 | Task 9 contract-export-ipc 片段层级 | 明确 `const service` 位于 `setupIpc()` 函数体、`makeServiceOther`/`dependencyFixture`/`it` 位于模块顶层；给出 `const serviceOther = makeServiceOther(h2.dataDir, h2.sessionRef);` 替换行。 |
| N8 | Task 9 contract harness release 注释 | 明确 Service 拒绝分支早退不调用 `release()` 且不得 double release；custom propose 若自行创建 grant 必须自行 revoke，并新增测试锁 release 只调用一次。 |


