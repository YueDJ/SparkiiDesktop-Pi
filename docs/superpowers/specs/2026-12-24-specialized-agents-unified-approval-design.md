# 专用智能体与外部工具纳入统一权限框架（P0b 独立设计）

日期：2026-12-24（P0b 第 3 版，按 R2 只读评审 BLOCK×11 + 非阻塞项修订）
状态：待 owner 确认、待架构师复核；本文件只定义 P0b 设计契约，代码改动在后续实施计划中按阶段落地。
实施范围：P0b 独立实施「专用智能体与外部工具纳入统一权限框架」，覆盖 `tender-radar`、`bid-writing`、`contract-review`、`procurement-review`、`knowledge-qa`、平台 `memory_*` 工具、`document.read` / `knowledge.*` 连接器工具、`workflow` tool step、`report.export` 保存路径二次授权与 `connector-action-executor`。
基线：当前 `origin/main` `af020c44`（P0/P1/P2 已合入，含 PR #176 / #197 / #201；行为基线 `8f619870`，`af020c44` 仅新增 radar 表面/annotations 等，未改动 `action-normalizer.ts`/`policy.ts`/`connector-contract.ts`/`gate.ts`/`runtime.ts` 等 P0b 核心权限文件；下文物证均已按 `af020c44` 复核，radar 相关行号按 `af020c44` 更新，其余引用仍适用于两提交）。P0 的 Task 18 已固化 `resourceArgs`、`deferredTarget: 'save-dialog'`、`connector.invoke`、`ConnectorActionExecutor` 初版契约（`packages/approval/src/security/connector-contract.ts:1-58`、`apps/desktop/electron/main/security/action-normalizer.ts:27-41,141-149,352-393`）。本版显式修订 `connector-contract.ts`（§2.2.4），不再声称冻结初版不可变；修订同步更新 `packages/approval/test/action-contract.test.ts`。
依据输入：
- 主 spec：`docs/superpowers/specs/2026-12-24-approval-audit-redesign-design.md` §3.1/§3.7/§4.1/§7/§8
- 架构师只读评审报告（B 部分）：`arch-review-approval.md` B.0–B.4
- P0b spec 架构评审报告：`arch-review-p0b-spec.md`（B1–B14 阻塞 + N1–N22 非阻塞）、`arch-review-p0b-spec-r2.md`（R2-B1–B11 阻塞 + N1–N22 非阻塞）
- 现状盘点报告（file:line）：`inventory-report.md`
- owner 定稿口径：`2026-12-24-approval-audit-final-decisions.md`
- 当前 main 代码复核（下文物证均按 `origin/main` `af020c44` 逐条复核；相对路径统一写全 `packages/...` 或 `apps/...`）

口径说明：
1. 工作区外普通文件读继续按 2026-12-01 口径 allow（只读、0 ask）；P0b 不改 P0 已落地的信任目录、高危二次确认、硬拒绝、原子写/备份与审计分层规则，只把 connector/外部/专用智能体/记忆/文档/知识工具纳入同一决策链，并落实主 spec 已定义但依赖 P0b 的行为。
2. 所有权限决策仍只在 Main 的 `RuntimeActionRouter` + `ActionNormalizer` + `evaluatePolicy` 做；Pi extension、Utility 进程、渲染层不新增第二道审批闸。
3. 本文不包含代码改动；所有新增/修改文件路径都是后续实施计划的任务落点。

## 1. 背景与现状盘点

### 1.1 五个绕过点与平台旁路

当前 P0/P1/P2 已落地本地文件/shell/高危/审批记忆/审计分层，但 connector、外部业务工具、专用智能体写工具与记忆工具仍存在下列旁路，导致 `evaluatePolicy`、高危二次确认、`requireApproval`、会话记忆、信任目录与统一 `action.*` 审计对其不生效。

| 旁路 | 当前代码物证 | 直接后果 |
| --- | --- | --- |
| **B1：模型工具非 read 一律走 `propose` 旁路** | `packages/agent-host/src/pi-runtime-tools.ts:117-162`：main-hosted read 走 `opts.connectorRead`（`:117-142`），其余非 read 一律 `opts.propose(connectorWriteProposal(...))`（`:157-162`）；`packages/agent-host/src/tool-registry.ts:273-292` 把 `ctx.propose`/`ctx.connectorRead` 传给 `buildPiRuntimeTools`。`memory_forget` 另走 `apps/desktop/electron/main/ipc.ts:818-833` 的平台特判分支，`apps/desktop/electron/main/memory/tools.ts:76-112` 再调 `deps.propose`（`:83-92`）。 | `report.export`、`tender.*` 写、`personal.*` 写、`bid.create_project`、`memory_forget` 从不进入 `RuntimeActionRouter`/`evaluatePolicy`；`pi-runtime-tools.ts:157` 没有 profile 声明工具校验。 |
| **B2：broker 直接 `gate.submit`，形成第二套审批** | `apps/desktop/electron/main/workflow.ts:76-135`：`broker.request` 直接 `rt.gate.submit(req, ...)`（`:78`），只做 `ownerActive`/超时与 `broker.decide`；`apps/desktop/electron/main/ipc.ts:889-909` 的 `bindProposalRequests` 仍把 Runtime 的 `proposal` 信封直接送 `broker.route`（`:905`）；`workflow.ts:693` 的 workflow `onProposal` 同样直接 `broker.route`。 | 模型/工作流提案绕开 `ActionNormalizer` 与策略；Runtime 仍保留一条无策略的 `proposal` 通道。P0b 过渡期旧通道只服务未迁移工具（§2.5/§4.1），Phase 5 移除。 |
| **B3：`decideApproval` 自行发 lease / 执行** | `apps/desktop/electron/main/ipc.ts:5420-5628`：批准后自行弹保存对话框（`:5461-5482`）、`updateApprovedPayload` 写 path（`:5471`）、合同导出目标校验（`:5484-5510`）、拼装合成 `SecurityAction`（`:5520-5540`）、`capabilityGateway.issue`（`:5541`）、`capabilityGateway.execute`（`:5564-5579`）与 fallback 执行（`:5600-5614`）。 | 审批状态机与执行器耦合；`decideApproval` 没有路径分类/高危判定；`ConnectorActionExecutor` 的目标绑定、CAS 与复核被绕过。 |
| **B4：workflow tool step 直接执行/直接 route** | `apps/desktop/electron/main/workflow.ts:417-530`：`runTool` 的 read 分支直接调用 `executeDocumentRead`/`runMainKnowledgeSearch`/`tool.handler`（`:430-514`）；非 read 分支直接 `broker.route(connectorWriteProposal(...))`（`:516-529`）。 | 工作流 tool step 成为第二套策略旁路；read 分支连 `action.*` 审计与 profile 声明校验都没有。 |
| **B5：`report.export` 延后保存路径从未二次分类** | descriptor 已固化为 `deferredTarget:'save-dialog'`（`action-normalizer.ts:141-149,366-368`），但模型调用仍走 `propose`（`pi-runtime-tools.ts:157`）；`requestExportReport` 仍是 `broker.route` 业务提案（`ipc.ts:4809-4844`）；保存对话框后由 `decideApproval` 直接写入 payload 并调用 `rt.executor.execute`（`ipc.ts:5461-5482,5564-5579`），最终 handler 直接 `mkdir + temp + rename` 写任意 `outPath`（`packages/connectors/src/report/index.ts:49-74`，`handler` 在 `:62-75`）。`requestExportReport` 旧执行优先使用 `payload.path` 跳过保存框（`ipc.ts:5461-5466`）。 | 保存对话框选择 `<dataDir>`/`C:/Windows`/`.sparkii`/`input/` 等不经过 `classifyPath`/高危二次确认；覆盖不展示旧文件摘要、不备份；renderer 可传 `summary.path` 绕过保存框；`requestExportReport` 返回 `{ok:true, approved}` 前没有完整的保存框/高危/原子写语义与错误形状。 |

补充旁路：`ContractExportService` 的 `report.export` 业务提案经 `deps.propose` 调 `broker.route`（`ipc.ts:6308-6344`；`apps/desktop/electron/main/contract-review/export-service.ts:592-623`），执行同样依赖 `decideApproval`（B3）；P0b 必须把它纳入共享执行器的 `business-proposal` 路径，否则 `decideApproval` 去执行化后会无人落盘。

### 1.2 各 profile 工具与当前实际路径

所有专用 profile 的生效工具来自 `agent/tools.yaml`（`packages/config/src/loader.ts:59,81`；`apps/desktop/electron/main/agent-registry.ts:33-54` 的 `tools ?? manifest.capabilities.tools ?? []`），不是 `manifest.capabilities.tools`。当前 `security/approval.yaml` 全部已收敛为 `requireApproval: []` + `timeoutMs: 300000`（如 `apps/desktop/agents/tender-radar/security/approval.yaml:1-2`、`apps/desktop/agents/bid-writing/security/approval.yaml:10-11`），schema 只解析这两个字段（`packages/config/src/schema.ts:57-65`、`apps/desktop/electron/main/security/profile-policy.ts:29-45`）。

| Profile | 工具（`agent/tools.yaml`） | 当前实际路径 | 当前审批/边界结论 |
| --- | --- | --- | --- |
| **bid-writing** | 本地 `read, ls, write, edit, delete, move`；连接器 `document.read, knowledge.search, report.export`（`apps/desktop/agents/bid-writing/agent/tools.yaml:1-10`） | 本地文件工具走 `requestAction` → Main `RuntimeActionRouter` → `evaluatePolicy`（`packages/agent-host/src/coding-tools.ts:289-327`、`workspace-tools.ts:113`、`tool-registry.ts:125-160`）；`document.read`/`knowledge.search` 走 `connectorRead` → `handleConnectorRead`（`ipc.ts:2412-2434,2580-2800`），`document.read` 另经 P0 过渡的 `authorizeDocumentReadPaths`（`apps/desktop/electron/main/security/document-access.ts:12-52`）；`report.export` 走 B1 propose → B2 broker → B3 `decideApproval` 保存框直写（`ipc.ts:5420-5628`、`packages/connectors/src/report/index.ts:49-74`）。 | 区内本地 CRUD allow；外部目录写 P0 已改 ask（主 spec P0）；`report.export` 当前 ask 但不经 `evaluatePolicy`，`workspaceBoundary` 已退役而 `apps/desktop/agents/bid-writing/security/approval.yaml:6-9` 注释仍写「P0b will wire it」；`approval.yaml` 的旧 strict 声明已不生效。 |
| **contract-review** | `document.read, knowledge.search, report.export, read`（`apps/desktop/agents/contract-review/agent/tools.yaml:1-4`；manifest 只有前三个，`manifest.yaml:14`） | `read` 本地 router；`document.read`/`knowledge.search` 走 `handleConnectorRead`；模型 `report.export` 走 B1–B3；渲染层「合同导出」走 `ContractExportService` 的 `propose` → `broker.route(auditMode:'business-proposal')`（`apps/desktop/electron/main/contract-review/export-service.ts:592-623`、`ipc.ts:6308-6344`）→ B3 执行；`verifyContractExportWorkspaceTarget` 仅在 `decideApproval` 内执行（`ipc.ts:5484-5510`）。 | 无本地写；`report.export` 已 ask 但策略/高危/保存路径边界不生效；`document.read` P0 过渡期对 trusted/external/high-risk 拒绝（`apps/desktop/electron/main/security/document-access.ts:31-47`）。 |
| **procurement-review** | 同 contract-review：`document.read, knowledge.search, report.export, read`（`apps/desktop/agents/procurement-review/agent/tools.yaml:1-4`） | 和 contract-review 共用 `handleConnectorRead`、`propose`/`decideApproval` 与 `ContractExportService` 代码路径。 | 同 contract-review；无自有写工具。 |
| **tender-radar** | 16 个外部工具：读 `tender.search, tender.get, analysis.get, news.list, sources.health, knowledge.search, personal.notes.get, radar.view.get`；写/高危 `tender.generate_analysis(high-risk), tender.claim, tender.status, tender.feedback, personal.notes.save, personal.manual.update, personal.followup, bid.create_project`（`apps/desktop/agents/tender-radar/agent/tools.yaml:1-17`；声明见 `packages/connectors/src/tender-radar/tools.ts:14-201`） | 读工具：`connectorRead` → `handleConnectorRead` 外部读分支（`ipc.ts:2593-2614`）→ `externalServices.invokeTool`（`apps/desktop/electron/main/external-service.ts:1396-1506`），含 `sessionPromptGuard`（`apps/desktop/electron/main/external-service-registration.ts:128-207`）与 `validateTarget`/`teamTarget`（`apps/desktop/electron/main/external-service.ts:1256-1301`）；写/高危：B1 `propose` → B2 broker → B3 `decideApproval` 合成 `connector.invoke` action（`ipc.ts:5520-5540`）→ lease → `guardApprovedExternalTarget`（`ipc.ts:5394-5418`）→ `externalServices.invokeTool`；`personal.*` 本地写由 `localExecutor`（`apps/desktop/electron/main/external-service.ts:1405-1412`、`apps/desktop/electron/main/tender-radar-local-tools.ts:12-120`）写 `agent-data`；`bid.create_project` 走 `contextHandoff`（`apps/desktop/electron/main/external-service.ts:1468-1504`）。 | 读工具 0 ask 但无引擎决策/`action.*`；写工具已 ask 但未经 `evaluatePolicy`，无法「本会话允许此工具」、无 `requireApproval`、无统一高危规则；`action-normalizer.ts:157-179` 的 `externalToolDescriptors` 未填 `resourceArgs`，target 不在 action resources 中。 |
| **knowledge-qa** | `knowledge.search, knowledge.fetch_document`（`apps/desktop/agents/knowledge-qa/agent/tools.yaml:1-3`） | 两者都是 `knowledgeConnector` 的 `sideEffect:'read', host:'main'` 工具（`packages/connectors/src/knowledge/index.ts:70-96`），走 `handleConnectorRead`（`ipc.ts:2615-2626,2744-2800`）；`knowledge.fetch_document` 内部经 `cacheRagFile`（`ipc.ts:2538-2578`）调用 `fetchAndCacheDocument` 写 `<dataDir>/rag-cache`（`ipc.ts:2563-2570`、`rag-open.ts:20-28`）。 | 当前 0 ask；无模型写文件工具；唯一「写」是平台内部 `rag-cache`，接入统一引擎后必须仍为平台受信 allow，不能按 `<dataDir>` 高危触发二次确认。 |
| **general（参照）** | `read, ls, grep, find, bash, edit, write, delete, move`（`apps/desktop/agents/general/agent/tools.yaml:1-9`） | 已由 P0 走统一 `requestAction`/router/`workspace-executor`/`host-shell`；`memory_*` 由 `saddle.ts:7,20` 平台追加，但 `memory_forget` 仍走 B1/`ipc.ts:818-833` 特判。 | P0b 不改 general 本地/shell 行为；只迁移 `memory_*` 与 `workflow` tool step（若 general 有 workflow）并收口未声明工具。 |

### 1.3 当前统一引擎缺口（P0b 要补的具体代码位置）

1. `externalToolDescriptors`（`action-normalizer.ts:157-179`）已生成 capability/approvalClass/risk，但**没有**从 `ExternalToolDefinition` 带出 `resourceArgs`，也不区分 local 工具的 `plugin` scope；实际 `normalize` 对无 pathArgs/resourceArgs 的外部工具得到 `resources: []`（`action-normalizer.ts:364-393`）；local 工具当前仍映射成 `fs.read`/`fs.write`（`:167-169`）。
2. `evaluatePolicy` 的 `evaluateBase` 对「非路径/空资源 fs.read / connector.invoke」会落到末尾 `platform.capability-not-granted` deny（`packages/approval/src/security/policy.ts:55-57,108-123`）；`human_required` 分支对非路径动作只给 `ask` + `memoryEligible:'session-tool'`（`:108-116`），没有 connector 读 allow 规则、没有 memory capability 规则、没有 `document.read` 的 `pathListArgs` 归一化。
3. `platformReadyFor` 只允许 `fs.read`/`fs.write`/`process.exec`（`apps/desktop/electron/main/runtime.ts:605-611`），`connector.invoke` 与 memory capability 会先被 `platform.not-ready` 拒绝（`policy.ts:165-167`）。
4. `RuntimeActionRouter` 归一化前没有「工具是否在当前 profile `tools` 声明」校验；当前只有 `handleConnectorRead` 的外部读分支检查 `rt.agentOf(profileId).tools.includes(req.toolName)`（`ipc.ts:2596-2597`），本地 `requestAction` 伪造工具名可绕过。
5. `memory_*` 在 `ipc.ts:818-833` 被特判绕开 router，`handleMemoryToolAction` 仍依赖 `propose`（`apps/desktop/electron/main/memory/tools.ts:19,83-92`），且该分支位于 `!actionRouter` 前以支持非 win32（`runtime.ts:524-613` 仅在 `win32` 构造 `security`）。P0b 去特判时必须处理非 win32/security 不可用路径（§2.9）。
6. `document.read` 的 P0 过渡实现 `authorizeDocumentReadPaths` 明确拒绝 high-risk/trusted（`apps/desktop/electron/main/security/document-access.ts:21-47`）；P0b 需按主 spec §8 第 11 条改为统一引擎判定 + 批准后身份复核。`executeDocumentRead` 实际只读取 `documents[0]`（`apps/desktop/electron/main/document-read.ts:505-514`），P0b 需收紧多文档语义（§2.2.4）。
7. `report.export` 的执行没有走共享 `workspace-backup.ts:29-51` 与 `atomic-file.ts:20-71`，`reportConnector` 自己 `writeFileAtomic`（`packages/connectors/src/report/index.ts:49-74`）；`ConnectorActionExecutor`/`ConnectorExportRequest`/`CONNECTOR_AUDIT_EVENTS` 初版契约已存在（`packages/approval/src/security/connector-contract.ts:1-58`）但缺执行上下文/错误码/结果载荷，且无实现文件（§2.2.4 显式修订）；`decideApproval` 仍承担执行（B3）。
8. `profile-policy.ts:5-7` 的 `CAPABILITIES` 硬编码不含新增 memory capability（§2.10）；`ApprovalGate.expire`（`packages/approval/src/gate.ts:132-145`）与 `broker.request` 计时器（`workflow.ts:82-114`）使用 profile `timeoutMs` 而不是 `proposal.timeoutMs`（§2.3/§2.2.4）。
9. `pi-runtime-tools.ts` 计算的 `supportsImages`/`imageLimits` 只传给 `connectorRead`（`:117-142`），P0b 改走 requestAction 后需要显式 Main 转发通道（§2.3/§2.4）。

### 1.4 诊断结论

1. P0/P1/P2 完成了本地信任域、单一决策引擎骨架、审计分层与内容策略；P0b 是「把已存在的外部/连接器/专用工具/记忆/文档读入口逐一接到同一个 Main 决策与执行编排上」，不是新增第二套权限。
2. `ConnectorActionExecutor` 必须落地为 `report.export`、外部/连接器工具与 `document.read` 的统一执行器；冻结初版契约不足以承载执行上下文/结果/错误码，P0b 显式修订并将 `decideApproval` 去执行化。
3. 所有 profile 迁移不改变既有读工具 0 ask 基线；写/高危工具原本已是 ask（propose），P0b 后只是改由引擎决策并补齐高危/记忆/审计边界；不会出现新的模型写工具从免审变 ask。

## 2. 目标架构

### 2.1 单一主链

```text
Pi tool（本地/连接器/外部/专用智能体/记忆）
  → RuntimeActionRequest（统一信封；executionHints 仅执行提示，Main 白名单清洗，不参与策略与 payloadHash）
  → RuntimeActionRouter（Main 唯一决策/执行编排）
      → 0. TaskGrant / lifecycle / owner / origin / current-profile declared tools 校验
      → ActionNormalizer（Main 可信描述符重建 action：pathArgs/pathListArgs/resourceArgs/
         deferredTarget/fixedResources、resource scope、risk、payloadHash）
      → evaluatePolicy（唯一 allow/ask/deny）
      → [ask: ApprovalGate 仅待决状态 + UI 传输；不再写工具动作 proposal.*]
      → revalidate target identity/parent/payloadHash/CAS
      → Main-only ExecutionAuthorization
      → 统一执行器：
          workspace-executor（fs.write 本地路径）
          host-shell（process.exec）
          connector-action-executor（connector.invoke / report.export /
            document.read / knowledge.* / 外部服务工具）
          memory executor（memory.read / memory.write；Win32 走主 router，非 win32 走同策略同执行器的轻量 memory-router）
      → action.* 安全审计（ask/approved/denied/allowed/failed；无 action.executed）
```

### 2.2 类型与描述符契约

#### 2.2.1 `packages/approval/src/security/types.ts`

- `CapabilityKind` 增加 `'memory.read'` 与 `'memory.write'`（`types.ts:1-7`）：`memory_search` 用 `memory.read`，`memory_remember`/`memory_forget` 用 `memory.write`。主 spec §3.1 只点名 `memory.write`，本 spec 补齐 `memory.read`，避免把记忆工具伪装成 `fs.read`；`memory_forget` 仍按主 spec 用 `memory.write`。
- 导出单一来源常量 `CAPABILITY_KINDS: readonly CapabilityKind[]`（含全部 8 个 capability），供 `profile-policy.ts` 与测试派生的白名单使用（消解硬编码漂移，§2.10）。
- 保留现有 `ResourceKind` 的 `'connector-target'`、`'memory'` 与 `ResourceScope` 的 `'plugin'`（`types.ts:32-49`）；P0b 首次实际使用它们：
  - 远程外部工具 target 资源：`{ kind:'connector-target', value:'connector-target:<targetId>', scope:'external' }`；
  - `personal.*` / `radar.view.get` 等本地 agent-data 工具：`scope:'plugin'`；
  - `memory_*`：`{ kind:'memory', value:'memory', scope:'external' }`（按主 spec §3.1）；审计 scope 由 `auditScopeOf` 显式映射为 `plugin`（§2.3/N14）。
- `SecurityAction` 保持 Main 重建；增加 Main-only 展示字段 `presentation?: { summary: string; details?: string[]; previewLines?: string[] }` 与 noop 标记 `noopReason?: 'memory-forget-empty'`（均不进入 `payloadHash`/`actionFingerprint`；Runtime 不可设置；`fingerprint.ts:8-30` 已只哈希安全字段）。`ExecutionAuthorization`（`types.ts:155-160`）仍是 Main-only `{ approvedHighRisk, actionId, approvedPayloadHash }`。
- `PolicyOutcome.memoryEligible` 沿用 `'session-shell' | 'session-tool' | null`（`types.ts:121-127`）；`high-risk` 永远 `null`。
- 新增 `RuntimeActionHints`（定义在 `packages/agent-host/src/runtime-actions.ts`，见 §2.3）作为非安全执行提示类型，不进入 `SecurityAction`。

#### 2.2.2 `apps/desktop/electron/main/security/action-normalizer.ts`

在现有 `NormalizedToolDescriptor`（`action-normalizer.ts:27-41`）与 `externalToolDescriptors`（`:157-179`）上做如下扩展，保留既有 `pathArgs`/`resourceArgs`/`deferredTarget` 字段语义：

```ts
export interface NormalizedToolDescriptor {
  toolName: string;
  capability: CapabilityKind;
  approvalClass: ActionApprovalClass;
  risk: SecurityRisk | ((args: Record<string, unknown>) => SecurityRisk);
  pathArgs?: string[];
  pathListArgs?: string[];          // 新增：数组参数内每个字符串走 classifyPath
  pathListMaxItems?: number;         // 新增：document.read = 1，超过即 INVALID_TARGET
  resourceArgs?: string[];
  deferredTarget?: 'save-dialog';
  fixedResources?: ResourceRef[];    // 新增：memory_* 固定资源（构造期校验并冻结）
  resourceScope?: 'external' | 'plugin';
  bindMemoryForgetHits?: boolean;    // 新增：仅 memory_forget=true，归一化必须调用 resolver
  presentation?: { summary: string; details?: string[]; previewLines?: string[] };
  processName?: string;
  externalEffect?: string;
  reason: string;
}
```

- `packages/connectors/src/external-tools.ts:4-13` 的 `ExternalToolDefinition` 增加可选 `resourceArgs?: string[]`；`packages/connectors/src/tender-radar/tools.ts:14-201` 为所有含 `targetTenderId` 参数的工具声明 `resourceArgs: ['targetTenderId']`：`tender.get`、`analysis.get`、`tender.generate_analysis`、`tender.status`、`tender.claim`、`tender.feedback`、`personal.notes.get`、`personal.notes.save`、`personal.manual.update`、`personal.followup`、`bid.create_project`；无 target 的工具不声明。
- `externalToolDescriptors(definitions)`（`action-normalizer.ts:157-179`）：
  - **所有外部服务工具统一 `capability: 'connector.invoke'`**（包括 `definition.local === true` 的 `personal.*`/`radar.view.get`），不再把 local 写映射成 `fs.write`、local 读映射成 `fs.read`；
  - `approvalClass`：`definition.sideEffect === 'read' ? 'auto' : 'human_required'`；
  - `risk`：`definition.sideEffect`（`read`/`write`/`high-risk` 原样保留）；
  - `externalEffect: 'connector'`；`resourceScope: definition.local ? 'plugin' : 'external'`；`resourceArgs: definition.resourceArgs`；`presentation: definition.approval ? { summary: definition.approval.summary, details: definition.approval.details } : undefined`；
  - `resourceArgs` 生成的 `connector-target` 资源使用 `scope: descriptor.resourceScope ?? 'external'`（`action-normalizer.ts:388-392` 修改），不再硬编码 `external`。
- 新增平台连接器/记忆描述符常量：
  - `PLATFORM_CONNECTOR_DESCRIPTORS`：
    - `document.read`：`capability:'fs.read'`、`approvalClass:'auto'`、`risk:'read'`、`pathListArgs:['documents']`、`pathListMaxItems:1`、`reason:'读取工作区/输入/信任目录/外部文档'`；
    - `knowledge.search`：`capability:'connector.invoke'`、`approvalClass:'auto'`、`risk:'read'`、`externalEffect:'connector'`、`resourceScope:'external'`、`reason:'检索知识库'`；
    - `knowledge.fetch_document`：同 `knowledge.search`，`reason:'读取知识库原文（内部缓存写入为平台受信）'`；
  - `PLATFORM_MEMORY_DESCRIPTORS`：
    - `memory_search`：`capability:'memory.read'`、`approvalClass:'auto'`、`risk:'read'`、`fixedResources:[{ kind:'memory', value:'memory', scope:'external' }]`；
    - `memory_remember`：`capability:'memory.write'`、`approvalClass:'auto'`、`risk:'write'`、同一 memory 资源；
    - `memory_forget`：`capability:'memory.write'`、`approvalClass:'human_required'`、`risk:'high-risk'`、同一 memory 资源；`bindMemoryForgetHits: true`（见下；不再使用未定义的 `resolveMemoryTargets` 字段）。
- **描述符合并与去重（N8）**：新增 `mergeToolDescriptors(...groups)`（导出在 `action-normalizer.ts`），固定顺序 `DEFAULT_TOOL_DESCRIPTORS → PLATFORM_CONNECTOR_DESCRIPTORS → PLATFORM_MEMORY_DESCRIPTORS → externalToolDescriptors(definitions)`，对全部结果做大小写不敏感重名检查，任何重复（含平台 descriptor 与外部工具撞名、平台工具名撞名）在启动装配期抛错；`runtime.ts:650-653` 改用 `mergeToolDescriptors` 构造 `toolDescriptors`（`:578-583` 的占位 normalizer 也使用 `mergeToolDescriptors(DEFAULT, PLATFORM_CONNECTOR, PLATFORM_MEMORY)`）。
- **归一化顺序与资源冻结（N2/N21）**：`ActionNormalizer.normalize`（`action-normalizer.ts:352-467`）固定：
  1. `deferredTarget === 'save-dialog'`：资源固定 `{kind:'connector', value: toolName, scope:'external'}`，且 **从 payload 中剥离 `path` 键**（`payload = freezePayload({...args} 删除 path)`，`payloadHash = hashPayload(payload)`，模型传入的 path 被忽略，见 §2.8.1）；
  2. 否则依次追加 `pathArgs`（每个 `classifyPath`）、`pathListArgs`（校验非空字符串数组；`pathListMaxItems` 限制，超过或缺失抛 `ActionNormalizationError('INVALID_TARGET', ...)`；每个元素 `classifyPath`）、`resourceArgs`（`scope = descriptor.resourceScope ?? 'external'`）；
  3. 追加 `fixedResources`（逐项深拷贝并 `Object.freeze`；构造期校验：`kind:'memory'` 必须 `value==='memory'` 且 `scope==='external'`，`connector`/`connector-target` 必须 `scope ∈ {'external','plugin'}`，其他非法 descriptor 在 `mergeToolDescriptors`/`createActionNormalizer` 阶段抛错）；
  4. 若此时 `resources.length === 0` 且 `descriptor.externalEffect === 'connector'`，追加固定 connector 资源 `{ kind:'connector', value: descriptor.toolName, scope: descriptor.resourceScope ?? 'external' }`；
  5. 所有 resource 对象在最终 action 前 `Object.freeze`（不与 descriptor 常量共享可变引用），`payload` 继续 `freezePayload`。
- **`memory_forget` 命中绑定（B6/R2-B10/N4/N20）**：`ActionNormalizerOptions` 增加 Main-only `resolveMemoryForgetTargets?: (query: string) => Array<{ id: string; text: string }>`（由 `runtime.ts` 用 `rt.memory.store.search(query,{limit:5,includeHistory:true}).filter(kind==='memory')` 构造；无 memory/settings 关闭返回空）。`createActionNormalizer` 构造期校验：存在 `bindMemoryForgetHits:true` 的 descriptor 而 `resolveMemoryForgetTargets` 缺失时直接抛错（fail closed；`runtime.ts` 与 §2.9 `memory-action-gateway` 都必须注入）。`normalize` 对 `memory_forget` 必须调用它，得到按 `id` 升序的命中列表：
  - 构造 `hitDigest = sha256(canonicalJson(hits.map(h => ({ id: h.id, textSha256: sha256(h.text) }))))`；
  - `payload = freezePayload({ query, hitIds: hits.map(h => h.id), hitDigest })`，`payloadHash = hashPayload(payload)`；`presentation = { summary: '删除 N 条记忆', previewLines: hits.map(h => '- ' + h.id + ' ' + compact(h.text)) }`，其中 `compact(text)` 去掉换行、单行截断至 200 字符（超出加 `…`），最多 5 行（N20）；`Proposal.preview` 仍经 Gate 现有 `audit.redactValue` 脱敏，审计侧 `payload_summary` 只记 query length+sha256/removed 数，不落原文；
  - 命中为空时 action 归一化为 `approvalClass:'auto'`、`risk:'read'`、`noopReason:'memory-forget-empty'`（capability 仍 `memory.write`，资源 memory/external）；`types.ts` 的 `SecurityAction` 新增 Main-only `noopReason?: 'memory-forget-empty'`，`evaluatePolicy` 对 `noopReason` 动作返回 allow `platform.trusted-memory` 并**跳过 `requireApproval` 升级**（即使 profile `requireApproval` 含 `memory.write`/`memory_forget` 也不弹审批；N4），执行器直接返回 `{ok:false, reason:'未找到匹配的记忆'}`；命中非空时保持 `human_required` + `risk:'high-risk'`，走高危二次确认。
- 新增 `ActionNormalizer.authorizeTarget(target, grant): Promise<ResourceRef>`（接口 `action-normalizer.ts:331-337`）供 `report.export` 保存路径二次分类使用；实现直接复用 `classifyPath`（`:216-329`）；原 `authorizeRead` 保留为同一实现别名（兼容 `memory-fence-canonical.test.ts:128` 等）。
- **`requestApproval` 的 presentation 消费契约（R2-B7/N3/N20）**：修改 `apps/desktop/electron/main/ipc.ts:660-684` 的 actionRouter `requestApproval`，固定组合规则：
  1. `const toolPres = writeToolPresentation(action.toolName, action.payload, action.presentation);`（`packages/agent-host/src/write-tool-presentation.ts:64-103`，第三参为 `{summary, details}` 时优先采用）；
  2. `summary = nonEmpty(action.presentation?.summary) ?? nonEmpty(toolPres.summary) ?? action.reason`；若 `action.capability === 'fs.write'` 且 `buildApprovalPreview` 含「可能影响」提示，仍按现有口径在 summary 前加该提示（`ipc.ts:666-671`）；
  3. `preview.lines` 按固定顺序拼接并过滤空行/重复：`action.presentation?.previewLines`（memory_forget 命中行）→ `action.presentation?.details`（tender.generate_analysis 成本提示等）→ `toolPres.preview?.lines`（report.export 标题/章节、合同导出摘要）→ `buildApprovalPreview(action)`（路径目标/旧文件摘要/其他工作区提示）；总行数截断至 100 行（每行沿用 300 字符展示上限）；
  4. `ProposalRequest` 其它字段保持现有 `capability/resourceKind/memoryEligible/highRiskCategory/timeoutMs` 赋值（`ipc.ts:675-684`）；
  5. 验收断言：P0b-A1 初始 `report.export` summary 为 `导出《title》`/预览含章节标题；P0b-A4 `tender.generate_analysis` summary `生成团队详评`/预览含 `预计成本 ¥2 · 约 1–3 分钟 · 缓存优先`（来自 descriptor `presentation`）；P0b-A11 `memory_forget` summary `删除 N 条记忆`/预览含 `- <id> <text>` 命中行。无 `presentation` 的旧工具保持 `writeToolPresentation`/`buildApprovalPreview` 原行为。

#### 2.2.3 `connector.invoke` 语义与策略（`packages/approval/src/security/policy.ts`）

- 适用：所有 `ExternalToolDefinition`（远程 `tender.*`/`bid.create_project`；本地 `personal.*`/`radar.view.get`；`knowledge.search`/`knowledge.fetch_document`）与 `report.export`；本地路径/shell 工具仍用 `fs.read`/`fs.write`/`process.exec`。
- `resources`：
  - `pathArgs`/`pathListArgs` 的工具有一个或多个 `path` 资源；
  - 有 `resourceArgs` 的工具有一个或多个 `connector-target` 资源（`value` 前缀 `connector-target:`，`scope` 为 `external|plugin`）；
  - 无 target 工具由 normalizer 补固定 connector 资源（`value: toolName`，`scope` 按 descriptor）；
  - `report.export` 为固定 connector 资源 `value:'report.export'`、`scope:'external'`，批准后保存路径另由 `bindSavePath` 绑定为额外 path 资源并更新 payloadHash。
- 策略（`evaluatePolicy` 现有顺序保持，新增/明确以下规则）：
  - **connector 读 allow**：`capability === 'connector.invoke' && approvalClass === 'auto'` 且 `resources.length > 0 && resources.every(r => kind ∈ {'connector','connector-target'} && scope ∈ {'external','plugin'})` → `allow`，`ruleId:'platform.connector-read'`（不写 `action.allowed`，见 §5.2；失败/拒绝写 `action.denied`/`action.failed`）。`document.read` 走既有 `fs.read` 路径规则（`workspace.read` / `trusted.read` / `workspace.read-outside`）。
  - **connector 写 ask**：`capability === 'connector.invoke' && approvalClass === 'human_required'` 且非高危 → 沿用 `evaluateBase` 的 `human_required` 分支 `ruleId:'platform.human-required'`，`memoryEligible: resources.every(kind !== 'path') ? 'session-tool' : null`（现有 `policy.ts:108-116`）；非路径 connector 工具因此得到「拒绝 / 允许一次 / 本会话允许此工具」；不产生 trust-dir（`runtime-action-router.ts:212-215` 仅 `ruleId==='platform.external-write'` 可用 trust-dir，`apps/desktop/src/trust/present.ts:58,64` 只在 `capability==='fs.write' && resourceKind==='path'` 显示「信任此目录」）。
  - **高危**：`risk === 'high-risk'` 的非路径动作走既有 `nonPathHighRisk` 分支（`policy.ts:169-186`）→ `ask` + `ruleId:'platform.high-risk-confirm'`、`risk:'high-risk'`、`memoryEligible:null`；`tender.generate_analysis` 与 `memory_forget`（命中非空）由此触发高危二次确认。
  - **记忆 allow**：`capability ∈ {'memory.read','memory.write'} && approvalClass === 'auto'` 且 `resources.length > 0 && resources.every(r => r.kind === 'memory' && r.scope === 'external')` → `allow`，`ruleId:'platform.trusted-memory'`（不写 `action.allowed`；保留 `memory.*` provenance）。空 resources 不满足（防空真放行）。`action.noopReason === 'memory-forget-empty'` 的动作固定返回 allow `platform.trusted-memory`，并在 `evaluatePolicy` 的 `requireApproval` 升级分支中显式跳过（N4；即使 profile 配置 `memory.write`/`memory_forget` 也不弹审批）。
  - `requireApproval` 仍按现有 `evaluatePolicy` 顺序只在基础 `allow` 之后升级为 `ask`（`policy.ts:198-209`，方案甲，见 §2.10）；`action.noopReason` 非空时不升级。
- `platformReadyFor`（`runtime.ts:605-611`）增加 `connector.invoke`、`memory.read`、`memory.write`；`ipc.ts` actionRouter 的 `platformReady` 包装再要求：`connector.invoke` 时 `rt.externalServices` 已装配，`memory.read/memory.write` 时 `rt.memory` 已装配且该 session `memoryEnabledFor(profileId)` 为真；不满足则 `platformReady:false` → `deny platform.not-ready`（fail closed）。非 win32 的 memory 路由走 §2.9。

#### 2.2.4 修订后的 `ConnectorActionExecutor` / 导出契约与身份链（B1/B2/B4/B5/N10）

`packages/approval/src/security/connector-contract.ts` 在 P0b **显式修订**（删除“初版冻结不可变”口径；同步更新 `packages/approval/test/action-contract.test.ts`）：

```ts
export type ConnectorAuditMode = 'engine-action' | 'business-proposal';
export type ConnectorExportErrorCode =
  | 'EXPORT_PATH_CANCELED'
  | 'TARGET_DENIED'
  | 'EXPORT_HIGH_RISK_DENIED'
  | 'EXPORT_OVERWRITE_CANCELLED'
  | 'BACKUP_FAILED'
  | 'ATOMIC_WRITE_FAILED'
  | 'APPROVAL_INVALIDATED'
  | 'IO_FAILED'
  // P0b 新增：身份/授权/复核/审计错误（与 workspace-executor 同码同义）
  | 'HIGH_RISK_UNAPPROVED'
  | 'AUTHORIZATION_INVALID'
  | 'PAYLOAD_CHANGED'
  | 'TARGET_CHANGED'
  | 'TASK_REVOKED'
  | 'AUDIT_FAILED';
export type ConnectorBindErrorKind =
  | 'pending-denied' | 'pending-expired' | 'pending-cancelled'
  | 'post-approval-cancel' | 'validation-failed'
  | 'task-revoked' | 'technical-failure' | 'audit-failed';
export type ConnectorExportFailureKind = ConnectorBindErrorKind;
export type ConnectorExportResult =
  | { ok: true; path: string; backupPath?: string; canonicalProposalId: string }
  | {
      ok: false;
      error: { code: ConnectorExportErrorCode; message: string };
      kind: ConnectorExportFailureKind;
      /** 仅 engine-action 有意义：唯一 action.denied/failed 已由 audit 端口写入则为 true；AUDIT_FAILED 时为 false。 */
      audited: boolean;
      canonicalProposalId?: string;
    };

export interface ConnectorExportAudit {
  /** Router 的 Main-only 适配器：唯一写 action.*；actionId 始终用 action.id；action 为当前绑定后 action。 */
  engineAction(event: {
    type: 'action.ask' | 'action.approved' | 'action.denied' | 'action.failed';
    action: SecurityAction; ruleId: string; detail: string;
    risk?: SecurityRisk; decision?: 'approved' | 'denied' | 'failed';
  }): Promise<void>;
  /** business-proposal 仅写具体 provenance 事件；proposal.* 由 ApprovalGate 唯一写。 */
  businessProvenance(event: {
    type: 'execution.blocked' | 'connector.export.failed' | 'connector.export.completed';
    proposalId: string; toolName: string; sessionId: string; detail?: string;
  }): Promise<void>;
}
/** Main-only 业务状态端口（由 ipc.ts 用 ApprovalGate 实现）；executor 是业务状态唯一调用方。 */
export interface ConnectorExecutionStatePort {
  assertExecutable(proposal: Proposal): boolean; // gate.isApprovedExecutable
  completeExecution(proposal: Proposal): Promise<Proposal | undefined>; // gate.completeApprovedExecution
  failExecution(proposal: Proposal, reason: string): Promise<Proposal | undefined>; // gate.failApprovedExecution
}
export interface ConnectorBindContext {
  action: SecurityAction;       // engine: 原 canonical action（id = A0）；business: buildBusinessAction(P1)
  proposal: Proposal;           // engine: 原 P1；business: 原 P1
  grant: TaskGrant;
  admission?: string;           // Main-only opaque admission token（仅传 P2 broker.request meta，不入 payload）
  audit: ConnectorExportAudit;
  state: ConnectorExecutionStatePort;
  assertOwner(): void;
}
export type ConnectorBindSavePathResult =
  | {
      ok: true; canonicalPath: string;
      approvedAction: SecurityAction;       // engine: id 恒为原 A0；business: id = canonicalProposal.id
      canonicalProposal: Proposal;          // 最终执行 proposal（无二次确认=P1 的 CAS 后对象；有二次确认=P2'）
      authorization: ExecutionAuthorization; // Main-only，不交给 Runtime
    }
  | {
      ok: false;
      error: { code: ConnectorExportErrorCode; message: string };
      kind: ConnectorBindErrorKind;
      audited: boolean;
      canonicalProposalId?: string; // 若已有候选 P_exec，供 executor failExecution/provenance 使用
    };
export interface ConnectorExportRequest {
  proposal: Proposal;                   // 初始 canonical approved proposal P1
  action: SecurityAction;               // 初始 canonical action（engine id=A0；business buildBusinessAction(P1)）
  grant: TaskGrant;                     // Main-only 活动授权；过期/撤销 fail closed
  admission?: string;                   // Main-only opaque admission token
  auditMode: ConnectorAuditMode;
  audit: ConnectorExportAudit;
  state: ConnectorExecutionStatePort;   // Main-only；engine 仅用 assertExecutable，business 用三者
  assertOwner(): void;
  bindSavePath(ctx: ConnectorBindContext): Promise<ConnectorBindSavePathResult>;
}
export interface ConnectorActionExecutor {
  executeApprovedExport(request: ConnectorExportRequest): Promise<ConnectorExportResult>;
}
```
- `CONNECTOR_AUDIT_EVENTS` 同步修订（R2-B1/B2/N5/N6/N20）：
  ```ts
  export const CONNECTOR_AUDIT_EVENTS = {
    'engine-action': {
      primaryDecisionOwner: 'router',
      secondaryConfirmation: ['action.ask', 'action.approved', 'action.denied'],
      canceled: ['action.denied'],
      failed: ['action.failed'],
      succeeded: [], // 不重复写 action.approved/action.executed
      businessEvents: [],
    },
    'business-proposal': {
      proposalStateOwner: 'gate',
      pendingCanceled: ['proposal.denied', 'proposal.expired', 'proposal.cancelled'],
      postApprovalCanceled: ['proposal.failed'],
      failed: ['proposal.failed', 'connector.export.failed'],
      succeeded: ['proposal.executed', 'connector.export.completed'],
      blockedProvenance: ['execution.blocked'],
      actionEvents: [],
    },
  } as const;
  ```
- `ApprovalGate` 增加三个 Main-only CAS API（`packages/approval/src/gate.ts`，**唯一写 `proposal.*` 的业务状态所有者**；R2-B6/N15）：
  - `isApprovedExecutable(expected: Proposal): boolean`：`current === expected && status==='approved' && !privacyRedacted && !this.opts.audit.containsValue(current) && hashPayload(payload)===payloadHash`。
  - `failApprovedExecution(expected: Proposal, reason: string): Promise<Proposal | undefined>`：要求 `isApprovedExecutable(expected)` 且 `!this.opts.audit.containsValue(current)`；成功后 `transition(p,'failed')`，若 `isBusinessAuditedProposal(p)` 则写一条 `proposal.failed`（metadata：actor=`system`，`decisionNote = reason.replace(/[\r\n]+/g,' ').slice(0,200)`，`payloadSummary = JSON.stringify({toolName:p.toolName,targetSystem:p.targetSystem})`，`decision:'failed'`），审计写入失败抛 `GateError('AUDIT_FAILED')` 且**不改变 map 状态**；否则写入 map 并返回 failed proposal。CAS/隐私/`containsValue`/哈希失败返回 `undefined` 且不写状态/审计。
  - `completeApprovedExecution(expected: Proposal): Promise<Proposal | undefined>`：同一 `isApprovedExecutable(expected)` + `!containsValue` 校验；成功后 `transition(p,'executed')`，仅 `isBusinessAuditedProposal` 写 `proposal.executed`（metadata 同上、`decision:'executed'`），审计失败抛 `GateError('AUDIT_FAILED')` 且不改变 map；返回 executed proposal 或 `undefined`。
  - `GateError.code` 扩展 `'AUDIT_FAILED'`；现有 `decide`/`expire`/`cancelMatching` 继续只对 pending 写 `proposal.approved/denied/expired/cancelled`。`approved -> denied/expired` **不新增**转换；已批准业务 proposal 的取消/硬拒绝/技术失败一律走 `approved -> failed`（合法转换，`packages/approval/src/proposal.ts:107-111`），由 `failApprovedExecution` 写 `proposal.failed`。
  - `ipc.ts` 构造 Main `ConnectorExecutionStatePort`：`{ assertExecutable: p => rt.gate.isApprovedExecutable(p), completeExecution: p => rt.gate.completeApprovedExecution(p), failExecution: (p,r) => rt.gate.failApprovedExecution(p,r) }`，注入 `ConnectorExportRequest`/`ConnectorBindContext`；handler/`ContractExportService` 不再直接调用 `completeApprovedExecution`/`failApprovedExecution`（R2-B1）。
- **`buildBusinessAction(proposal, grant)` 完整定义（R2-B5）**：导出在 `apps/desktop/electron/main/security/connector-action-executor.ts`：
  ```ts
  export function buildBusinessAction(proposal: Proposal, grant: TaskGrant): SecurityAction {
    return {
      id: proposal.id,
      subjectId: proposal.decisionBy ?? grant.actorId,
      taskId: grant.taskId,
      sessionId: proposal.sessionId,
      agentId: grant.agentId,
      profileId: proposal.profileId,
      toolName: proposal.toolName,
      capability: 'connector.invoke',
      approvalClass: 'human_required',
      resources: [{ kind: 'connector', value: proposal.toolName, scope: 'external' }],
      payload: proposal.payload,
      payloadHash: proposal.payloadHash,
      risk: proposal.risk,
      reason: proposal.summary,
      externalEffect: 'connector',
      ...(proposal.presentation ? { presentation: proposal.presentation } : {}),
    };
  }
  ```
  `report.export`/合同导出均因此具备 `externalEffect:'connector'`、完整身份字段与合法 fingerprint，`CapabilityGateway.issue` 可正常签发/消费 lease；business 成功路径必须有真实 lease 断言（P0b-A7/A12）。
- **`report.export` 单一权威身份链（B2/R2-B3/B4）**：
  - **engine-action**：`A0 = 原始 action.id`（normalizer 生成的 UUID；初始 proposal `P1.requestId === A0`，`P1.id` 为 Gate UUID）。`validateApproval(action, resolution)` 签名保持 `(action, resolution)`（不引用不存在的 `outcome`），使用 `P1.risk`；对初次批准强制 `P1.requestId===A0 && P1.executionMode==='caller' && P1.auditMode==='engine-action' && P1.parentActionId===undefined && P1.payloadHash===hashPayload(P1.payload)===action.payloadHash && P1.risk===action.risk && P1.status==='approved' && !P1.privacyRedacted && !rt.audit.containsValue(P1)`，返回 `{ action: {...action, id:A0, payload:P1.payload, payloadHash:P1.payloadHash, risk:P1.risk, subjectId:P1.decisionBy??action.subjectId, reason:P1.summary, presentation: action.presentation}, canonicalProposal: P1 }`（`presentation` Main-only 不参与 hash）。
  - 二次确认（高危/覆盖）由共享 Main helper `requestSecondaryExportConfirmation`（`apps/desktop/electron/main/security/connector-action-executor.ts` 导出，`mainBindSavePath`/`requestExportBindSavePath` 共用；§2.7 白名单）创建 **新建 pending Gate proposal** `P2`：`id/requestId` 全新，`parentActionId = A0`，`parentProposalId = P1.id`，`payload = boundPayload`，`risk = highRisk ? 'high-risk' : 'write'`，`executionMode:'caller'`，`auditMode:'engine-action'`，`capability:'connector.invoke'`，`resourceKind:'path'`，`memoryEligible:null`，`timeoutMs = P1.timeoutMs`，`preview` 为旧文件摘要/预览；经 `broker.request(proposal, {sessionId, profileId, taskId: grant.taskId, admission}, assertOwner)`（meta 含 grant.taskId+admission，使 `ownerActive`/`decideApproval` 校验 owner/admission；R2-B4）触发 UI（`sparkii:event:approval`），由 `decideApproval` 只 `gate.decide+broker.decide` 返回；通过 `audit.engineAction` 写一条 `action.ask`（ruleId `platform.high-risk-confirm` / `report.export.overwrite-confirm`）与一条 `action.approved`（或拒绝/超时/取消写一条 `action.denied`），审计 `actionId` 恒为 `A0`（event.action 使用绑定后 action shape，见 §2.3）。拿到 canonical `P2` 后非破坏校验 `P2.status==='approved' && !P2.privacyRedacted && !rt.audit.containsValue(P2) && P2.parentActionId===A0 && P2.parentProposalId===P1.id && P2.toolName===A0.toolName && P2.sessionId/profile/task 与原一致 && P2.payloadHash===hashPayload(P2.payload) && P2.risk===expectedRisk`，再 CAS `P2' = gate.updateApprovedPayload(P2, boundPayload)`；要求 `P2'` 存在且 `gate.isApprovedExecutable(P2')` 为真、`P2'.payloadHash===hashPayload(boundPayload)`。最终 `approvedAction` 的 `id` 恒为 `A0`，`payload=P2'.payload`，`payloadHash=P2'.payloadHash`，`risk=P2'.risk`，`resources=[...A0.resources, pathResource]`，其余身份字段沿用 A0，`externalEffect:'connector'`；`canonicalProposal=P2'`；`authorization={approvedHighRisk: highRisk, actionId:A0, approvedPayloadHash:P2'.payloadHash}`。
  - 无二次确认：CAS `P1' = gate.updateApprovedPayload(P1, boundPayload)`；要求 `P1'` 存在且 `gate.isApprovedExecutable(P1')` 为真且 hash 匹配；`approvedAction.id=A0`、`payloadHash=P1'.payloadHash`、`canonicalProposal=P1'`、`authorization={approvedHighRisk:false, actionId:A0, approvedPayloadHash:P1'.payloadHash}`。
  - `executeApprovedExport` 入口校验 `request.state.assertExecutable(request.proposal)`，再校验 `approvedAction.id === request.action.id`（engine）/ `=== canonicalProposal.id`（business）、`approvedAction.payloadHash === hashPayload(approvedAction.payload) === canonicalProposal.payloadHash`、`authorization.actionId===approvedAction.id && authorization.approvedPayloadHash===approvedAction.payloadHash`、`canonicalProposal.status==='approved' && !canonicalProposal.privacyRedacted && request.state.assertExecutable(canonicalProposal)`、以及 engine 的父链 `canonicalProposal.id===request.proposal.id || (canonicalProposal.parentActionId===request.action.id && canonicalProposal.parentProposalId===request.proposal.id)`；任一失败 → `APPROVAL_INVALIDATED`/`PAYLOAD_CHANGED`/`AUTHORIZATION_INVALID` 并 fail closed（engine 写一条 action.denied/failed，business 调 `state.failExecution` + provenance）。**执行/lease/审计使用 `canonicalProposal`（P2' 或 P1'）与绑定后的 `approvedAction`，不再使用 stale P1（若 P2 存在）**。
  - **business-proposal**：`request.proposal = P1`（canonical approved，初始 `P1.id`），`request.action = buildBusinessAction(P1, grant)`；二次确认由同一 `requestSecondaryExportConfirmation` helper 新建 `P2`（新 `id/requestId`，`parentProposalId=P1.id`，`executionMode:'proposal'`，`auditMode:'business-proposal'`，`timeoutMs/preview` 继承 P1，`risk = highRisk?'high-risk':'write'`），经 `broker.request` 等待 `decideApproval` 返回；审核 `P2.status==='approved' && !privacyRedacted && !rt.audit.containsValue(P2)`；通过 CAS 绑定 path 得到 `P2'`；`approvedAction.id = P2'.id`、`canonicalProposal = P2'`（无二次确认则 CAS 后 `P1'`，`approvedAction.id=P1'.id`、`canonicalProposal=P1'`）。**执行状态归属 `P_exec`**（有二次确认=P2'，无=P1'）；**所有状态转换由 `executeApprovedExport` 内部通过 `request.state` 完成，handler/`ContractExportService` 不调用 Gate 状态 API**：
    * 成功：`state.completeExecution(P_exec)` 返回 executed 或 `undefined`（CAS/隐私/`containsValue` 失败）→ `undefined` 时返回 `APPROVAL_INVALIDATED`/`kind:'validation-failed'` 并写 error-store（不写 `proposal.executed`）；成功写 `audit.businessProvenance('connector.export.completed')`；返回 `{ok:true,path,backupPath?,canonicalProposalId:P_exec.id}`；
    * 已批准后取消/硬拒绝/高危拒绝/覆盖取消/owner 撤销（`bindSavePath` 返回 `kind:'post-approval-cancel'|'validation-failed'|'task-revoked'`）：调 `state.failExecution(P_exec, code)`（Gate 写 `proposal.failed`；`undefined` 则 fail closed）、写 `businessProvenance('execution.blocked')` 一次；
    * 技术失败（备份/原子写/目标变化/授权/IO/CAS 后校验，`kind:'technical-failure'`）：调 `state.failExecution(P_exec, code)`、写 `businessProvenance('connector.export.failed')` 一次（可再写 `execution.blocked` 一次）；
    * 二次确认 `P2` 仍 pending 被拒/超时/取消（`kind:'pending-denied'|'pending-expired'|'pending-cancelled'`）：Gate 已写 `P2` 的 `proposal.denied/expired/cancelled`，**不调用 `failExecution(P1/P2)`**，`P1` 保持 `approved` 作为父级历史，只写一次 `businessProvenance('execution.blocked')`；
    * `AUDIT_FAILED`/`kind:'audit-failed'`：fail closed，不写文件（若在写前）；返回 `{ok:false,error:{code:'AUDIT_FAILED',...},kind:'audit-failed',audited:false}`，不重复写审计；
    * 返回失败结果均带 `{ ok:false, error, kind, audited:false, canonicalProposalId? }`；handler/ContractExportService 只按结果写 error-store/export-log，不再改状态。
  - **`validateApproval` 返回形状兼容（B13/R2-B4）**：`RuntimeActionRouterOptions.validateApproval` 允许返回 `SecurityAction | { action: SecurityAction; canonicalProposal?: Proposal } | null`；生产 `ipc.ts` 返回扩展对象，旧 P0/P1 单测 harness 返回裸 `SecurityAction` 仍可用（router 仅在扩展对象时向 execute 传 `canonicalProposal`；旧 harness 不涉及 report.export）。生产分支初次/二次均强制 `!privacyRedacted && !rt.audit.containsValue(proposal)`。
- `connector-action-executor.ts` 新增接口（Main-only，不改变 `ConnectorActionExecutor` 公共方法）：
  ```ts
  export type ConnectorExecutionOutcome =
    | { result?: unknown }
    | { failure: { decision: 'denied' | 'failed'; code: string; message: string; ruleId: string; audited: boolean } };
  export interface MainConnectorActionExecutor extends ConnectorActionExecutor {
    executeConnectorAction(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome>;
    executeConnectorRead(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, audit: ConnectorExportAudit, hooks: { assertOwner: () => void; hints?: RuntimeActionHints }): Promise<ConnectorExecutionOutcome>;
  }
  ```
  失败结果的 `audited` 标志：`connector-action-executor` 在 engine 路径通过 `audit.engineAction` 写唯一一条最终 `action.denied`/`action.failed` 后置 `true`，Router 见到 `audited:true` 不再重复写；bonding/bindSavePath 返回 `error.audited` 同理；`AUDIT_FAILED` 时 `audited:false`，Router 见到 `code==='AUDIT_FAILED'` 直接返回失败不再尝试写审计（避免循环），不执行副作用。其他执行器抛错仍由 Router 写一条 `action.failed`。这将“action.* 唯一归属 Router/Main 审计适配器”与“executor 不直接写库”统一起来（B5/R2-B2）。
- **`executeConnectorAction` / `executeConnectorRead` guard 与 target 校验契约（R2-B8/N5；与 §3.1/§5.1/§5.3 完全一致）**：
  - **所有外部工具（local 与 remote，读与写）执行前必须通过 `sessionPromptGuard(sessionId, profileId)`**（未装配时无操作；返回 `{ok:false}` 时按原错误码拒绝，不产生任何副作用）；local 写还必须前置保留 `localExecutor` 的 session principal、privacy 开关、联系人/字段校验；remote 非 `contextHandoff` 写前置 `sessionPromptGuard` + `externalServices.validateProposalTarget`（target/role/privacy=team 复核）；`bid.create_project` 等 `contextHandoff` 工具**跳过外层 `validateProposalTarget`**，只做前置 guard，然后 `invokeTool` 内的 `resolveImportTarget` 做唯一一次 target/role 复核（调用计数测试断言无重复 `teamTarget`）。
  - **读工具**（`executeConnectorRead`）：执行后再做一次 `sessionPromptGuard`；若后置 guard 失败则丢弃已读取结果，返回 `failure`（decision `denied`、code `CONNECTOR_DENIED`、ruleId `privacy.session-isolated`），无副作用；前置 guard 失败同样不调用外部/local。
  - **写工具**（`executeConnectorAction`）：前置 guard/target/principal 失败不执行；执行成功后若后置 `sessionPromptGuard` 失败，**不把已完成的写改判失败、不写 `action.failed`、不返回可重试失败**：返回成功结果，额外写一条 `connector.guard-post-failed` 元数据 provenance（action/ decision `allowed`、仅 toolName+code，无正文），后续调用由前置 guard 拒绝（不重复写外部/不重复建项目）。
  - **失败映射**：前置/执行中工具返回 `{ok:false}` 或抛错时，`executeConnectorAction`/`executeConnectorRead` 在 engine 路径通过 `audit.engineAction` 写唯一一条 `action.failed`/`action.denied`（`audited:true`）并返回 `failure`；若 `audit.engineAction` 抛错则返回 `{failure:{decision:'failed',code:'AUDIT_FAILED',ruleId:'audit.failed',audited:false}}`，Router 直接返回失败不再重试写审计；不静默回退旧 propose。`contextHandoff` 成功结果形状、`context.opened|blocked` 审计与回滚语义不变。
- `ConnectorExportErrorCode`（含 `AUDIT_FAILED`）与 `ContractExportResult` 映射（N9）在 §2.8.2 固定。

### 2.3 Router 决策、审计与执行顺序（固定）

`RuntimeActionRouter.route`（`apps/desktop/electron/main/security/runtime-action-router.ts:317-509`）在现有步骤上固定为：

```text
0. lifecycle/owner/admission 校验（失败 deny）；若 options.declaredToolsOf 提供则校验
   profile 声明工具（失败 deny ruleId:'profile.tool-not-declared', code:'TOOL_NOT_DECLARED'，
   写 action.denied 元数据）；optional declaredToolsOf 缺省时保持旧 harness 兼容模式（§2.11）
1. ActionNormalizer.normalize（Main 可信描述符重建 action，失败 ACTION_NORMALIZATION_FAILED）
2. 硬拒绝：critical/scope/hardDenyReason/trustAnchor、hardDenyRule、plan mode 非读、
   platformReady=false → deny（action.denied）
3. 高危（一）：高危段名/资源 highRiskReason/scope high-risk（对 workspace/input/scratch/
   trusted/external/plugin 一律生效）与非路径 action.risk==='high-risk' → ask(strong)
   ruleId:'platform.high-risk-confirm', risk:'high-risk', memoryEligible:null，跳过记忆/信任
4. 基础策略（evaluateBase）：
   - fs.read 路径规则（workspace/trusted/外部读 allow；input 只读；高危已在第 3 步截住）
   - fs.write 路径规则（workspace/scratch/trusted allow；external ask platform.external-write；
     input deny；高危已截住）
   - process.exec shell 分级（既有 P0）
   - connector.invoke auto 读 → allow platform.connector-read
   - memory.read/memory.write auto → allow platform.trusted-memory
   - approvalClass human_required 非路径 → ask platform.human-required, memoryEligible:'session-tool'
   - 其他未授权 → deny platform.capability-not-granted
5. profile 收紧 requireApproval：仅当第 4 步结果为 allow、action.noopReason 为空 且命中
   capability/toolName → 升级 ask ruleId:'profile.require-approval', memoryEligible:null（方案甲）
6. 审批记忆：仅非高危、非 requireApproval、非 noopReason 的 ask 按会话记忆 allow（shell/session-tool）
7. 执行前 revalidate（路径 identity/parent；连接器目标/隐私/owner）与 payloadHash 校验；
   失败 action.denied/action.failed
8. 批准后 validateApproval：按 requestId/actionId、payloadHash、executionMode、auditMode、
   parentActionId/parentProposalId 严格匹配，返回 {action, canonicalProposal?}；失败 action.denied；
   所有批准/二次/CAS 后校验强制 !privacyRedacted && !audit.containsValue(proposal)
9. Main-only ExecutionAuthorization{approvedHighRisk, actionId, approvedPayloadHash}
10. 分派执行器（§2.4），经 execute 第 4 参 context 传入 executionHints + assertOwner/assertTask +
    admission + proposal/canonicalProposal（见 §2.4）；成功 executed；failure 若 audited=false
    由 router 补写唯一一条 action.denied/failed；failure 若 audited=true 或 code==='AUDIT_FAILED'
    不重复写；不写 action.executed；action.allowed 仅对非零审计 allow 规则写
```

- **审计归属唯一规则（B5）**：
  - 新增 Main 共享审计 helper `apps/desktop/electron/main/security/action-audit.ts`（导出 `auditActionDecision`、`auditScopeOf`、`ZERO_AUDIT_ALLOW_RULES`、`ConnectorExportAudit.engineAction` 适配器），Router 与 §2.9 `memory-action-gateway` 共用同一格式/规则（N18）；它是唯一能写 `action.*` 的实现；`connector-action-executor`/`bindSavePath` 不直接接触 AuditStore，只通过 `audit.engineAction` 请求写入。
  - engine `report.export` 精确事件序列（同一 `actionId = A0`，每条恰好一次）：
    | 场景 | 决策行 | 行数 |
    | --- | --- | --- |
    | 无二次确认成功 | ask, approved | 2 |
    | 无二次确认取消/硬拒绝/CAS 失败 | ask, approved, denied | 3 |
    | 无二次确认备份/原子写/目标变化/授权失败 | ask, approved, failed | 3 |
    | 二次确认成功 | ask, approved, ask, approved | 4 |
    | 二次确认拒绝/超时/取消 | ask, approved, ask, denied | 4 |
    | 二次确认通过后 CAS 失败/技术失败 | ask, approved, ask, approved, denied/failed | 5 |
    初次事件 `action` 为原始 A0；二次确认/绑定/终态事件的 `event.action` 为绑定后的 `approvedAction`（`id` 仍 A0，`payloadHash` 为绑定后 hash，`risk` 为最终 risk；N17）。`audited:true` 防止 Router 重复写；测试按上表断言精确行数/ruleId/actionId。
  - business 的 `proposal.*` 仅由 `ApprovalGate`（`decide`/`expire`/`cancelMatching`/`isApprovedExecutable`/`failApprovedExecution`/`completeApprovedExecution`）写；`connector-action-executor` 只通过 `audit.businessProvenance` 写具体 `execution.blocked`/`connector.export.failed`/`connector.export.completed`，且每类终态只写一次；Gate 与 executor 不写重复事件（N11/R2-B2）。
  - `proposal.*` 与 `action.*` 绝不互串；`business-proposal` 永不写 `action.*`。
- 审批记忆 key（`approval-memory.ts:15-37`、`runtime-action-router.ts:377-411`）：`session-tool` 使用 `sessionId + toolName + action.resources[0]?.value ?? ''`；带 target 的外部工具（如 `tender.status`）resourceKey 为 `connector-target:<targetId>`，因此「本会话允许此工具」按工具+目标记住，换 target 需再次确认；`report.export` 资源为 `report.export`（按工具+固定资源记住）；`requireApproval` 与高危 `memoryEligible:null`，永不进入会话记忆；trust-dir 仅 `platform.external-write` 路径外部写可走（`runtime-action-router.ts:212-215`）。
- `action.allowed` 零审计 allow 规则集合（`runtime-action-router.ts:103-109`）增加 `'platform.connector-read'`、`'platform.trusted-memory'`，保留既有 `workspace.read/workspace.crud/trusted.read/trusted.crud/task-grant`；其余非零 allow 仍写 `action.allowed`（例如 `document.read` 外部路径沿用 `workspace.read-outside`）。
- **`auditScopeOf`（N14）**：在 `runtime-action-router.ts:111-125` 的优先级最前（high-risk 之后、process.exec 之前）增加：若 `action.capability ∈ {'memory.read','memory.write'}` 或任一资源 `kind==='memory'` → 返回 `'plugin'`；memory 审计行 `scope:'plugin'`、`capability:'memory.read'|'memory.write'`，源 provenance `memory.*` 仍保留；`personal.*` 走 `plugin` 资源返回 `plugin`。
- **`executionHints` 转发与 execute context（B8/R2-B4）**：`RuntimeActionRequest` 增加可选 `executionHints?: { supportsImages?: boolean; imageLimits?: { maxWidth?: number; maxHeight?: number; maxBytes?: number; jpegQuality?: number } }`；Router 在 `route` 入口用 Main 白名单清洗（仅接受布尔/有限正数，`maxWidth/maxHeight ≤ 4096`、`maxBytes ≤ 16*1024*1024`、`jpegQuality 1..100`，越界丢弃而不是失败），**不进入** `SecurityAction`、`payloadHash`、策略；`RuntimeActionRouterOptions.execute` 签名扩展为：
  `execute(action, grant, auth, context?: { proposal?: Proposal; canonicalProposal?: Proposal; executionHints?: RuntimeActionHints; assertOwner: () => void; assertTask: () => void; admission?: TaskAdmissionToken })`。
  Router 在 `route` 内实现 `context.assertOwner = context.assertTask = assertTask`（使用 `lifecycle.assertActive(sessionId, grant.taskId)` 与 `assertCurrentAdmission(sessionId, admission)` + origin 验证，捕获当前 admission token 放进 `context.admission`；若为旧 harness 不传则仍可调用）；`context.canonicalProposal = validated.canonicalProposal`（生产 extended 返回）；`context.proposal = validated.canonicalProposal ?? options.proposalOfApproval?.(approval.proposalId)`（新增可选 option `proposalOfApproval?: (proposalId: string) => Proposal | undefined`，生产 `ipc.ts` 传 `id => rt.gate.get(id)`；旧 harness 返回裸 action 且无该 option 时 `proposal/canonicalProposal` 为 undefined，不涉及 report.export）。`ipc.ts` 对 `document.read` 传给 `executeConnectorRead(action, grant, auth, audit, { assertOwner: context.assertOwner, hints: context.executionHints })` → `executeDocumentRead` 的 `supportsVision: hints?.supportsImages === true`、`imageLimits` 取 `hints?.imageLimits`（对齐 `document-read.ts:394-430,570`）。
  `ipc.ts` 对 `report.export` 传 `{ proposal: context.proposal!, action, grant, admission: context.admission, auditMode:'engine-action', audit, state: executionStatePort, assertOwner: context.assertOwner, bindSavePath: mainBindSavePath }`；对 `executeConnectorAction` 传 `{ assertOwner: context.assertOwner }`；对 memory executor 传 `{ assertOwner: context.assertOwner }`。P2 `broker.request` meta 使用 `{ sessionId, profileId, taskId: grant.taskId, admission: context.admission }` 并传 `assertOwner`；若审批等待中 task/admission 被替换则 `assertOwner` 失败、不执行（P0b-A7/A12 负向测试）。策略/审计不读取 hints。
- **真实过期（N7）**：`ApprovalGate.expire`（`gate.ts:132-145`）使用 `const timeout = p.timeoutMs ?? this.profileOf(p.profileId).policy.timeoutMs`；`broker.request` 的 `setTimeout`（`workflow.ts:82-114`）使用 `p.timeoutMs ?? rt.profileOf(meta.profileId).profile.security.approval.timeoutMs`；`submit` 已按 profile 填默认 `timeoutMs`。二次确认 `P2` 显式继承 `P1.timeoutMs`，因此 UI 倒计时与真实过期一致；测试覆盖 profile timeout 60s、P2 继承 60s 实际过期。

### 2.4 执行器分派

`ipc.ts:593-658` 的 `createRuntimeActionRouter({ execute })` 按 action 分派（`execute` 接收第 4 参 `context`，含 `proposal/canonicalProposal/executionHints/assertOwner/assertTask/admission`）：

| action 判定 | 执行器 | 说明 |
| --- | --- | --- |
| `capability === 'fs.write'` | `rt.security.workspaceExecutor.execute(action, grant, auth)` | 现有本地写/删/移/备份/原子写不变（`workspace-executor.ts:408-490`） |
| `capability === 'fs.read'` 且 `toolName ∈ {read,ls,grep,find}` | 现有 canonicalPath 授权返回 | Utility 进程本地执行读/搜索，保持 P0 |
| `toolName === 'document.read'` | `connectorActionExecutor.executeConnectorRead(action, grant, auth, audit, { assertOwner: context.assertOwner, hints: context.executionHints })` | 批准后复核路径身份/高危 auth，用 canonicalPaths 覆盖 `args.documents` 后 `executeDocumentRead` |
| `capability === 'process.exec'` | `rt.security.hostShell.run` | 现有 P0 shell 不变 |
| `capability === 'connector.invoke'` 且 `toolName === 'report.export'` | `connectorActionExecutor.executeApprovedExport({ proposal: context.proposal!, action, grant, admission: context.admission, auditMode:'engine-action', audit, state: executionStatePort, assertOwner: context.assertOwner, bindSavePath: mainBindSavePath })` | `context.proposal` 固定为 `validateApproval` 返回的 `canonicalProposal ?? proposalOfApproval(approval.proposalId)`；缺 proposal 时 `TARGET_INVALID`/fail closed；结果按 §2.2.4 校验 |
| `capability === 'connector.invoke'` 其他 | `connectorActionExecutor.executeConnectorAction`（写/高危）或 `executeConnectorRead`（读） | 均传 `audit` + `{ assertOwner: context.assertOwner }`；根据 `approvalClass`/`toolName` 区分；读含 `knowledge.*` 与外部读 |
| `capability ∈ {'memory.read','memory.write'}` | 新 `executeMemoryToolAction`（`apps/desktop/electron/main/memory/tools.ts`，纯执行无 propose） | 统一返回 `ConnectorExecutionOutcome`（`{result}|{failure}`，`failure.audited:false`）；remember/search allow；forget 高危批准后按绑定 hitIds/digest 删除；`MEMORY_TARGETS_CHANGED`/owner 失败返回 `failure`，Router 按 §2.4 写唯一一条 `action.failed`/`action.denied`（N9） |
| 其他 | 抛错 → `action.failed`/`ACTION_EXECUTION_FAILED` | fail closed |

- **memory executor 失败映射（N9）**：`executeMemoryToolAction` 改为返回 `ConnectorExecutionOutcome`（`{ result } | { failure:{decision,code,message,ruleId,audited:false} }`）；`MEMORY_TARGETS_CHANGED` → failure `{decision:'failed', code:'MEMORY_TARGETS_CHANGED', ruleId:'memory.targets-changed', audited:false}`，同时先写 `memory.forget` failed provenance（只记 query hash/当前 digest 元数据，无正文）；owner 失效 → failure `{decision:'denied', code:'TASK_REVOKED', ruleId:'task-grant.revoked', audited:false}`；普通执行错误 → failure `{decision:'failed', code:'MEMORY_TOOL_FAILED', ruleId:'memory.execution-failed', audited:false}`。Router/`memory-action-gateway` 见到 `audited:false` 各写唯一一条 `action.failed`/`action.denied` 并返回对应 status；写审计失败转 `AUDIT_FAILED` fail closed。
- `ipc.ts` 的 router `execute` 对 `failure`：若 `audited:true` 或 `code==='AUDIT_FAILED'` 直接构造 `status: decision==='denied' ? 'denied' : 'failed'` 返回（不再写 action，AUDIT_FAILED 不再尝试写审计）；若 `audited:false` 由 router 写一条 `action.denied`/`action.failed` 后返回；`result` 路径返回 `executed`。
- `RuntimeActionRouterOptions.execute` 新参数可选；现有测试 harness 的最少 3 参函数在 TS 中可赋值给多参回调，保持 P0/P1 验收可编译（B13）。

### 2.5 移除模型工具 `propose` 旁路（终态与灰度过渡）

**终态（Phase 5 完成）必须满足：任何模型工具都不存在绕过 `evaluatePolicy` 的 `propose` 分支。**

- `packages/agent-host/src/pi-runtime-tools.ts:89-162`：
  - `buildPiRuntimeTools` options 改为 `{ tools; requestAction(request: RuntimeActionRequest): Promise<ActionExecutionResult> }`，删除 `propose` 与 `connectorRead` 参数/调用；
  - 每个工具 `execute` 统一执行 `requestAction({ requestId: toolCallId, toolCallId, toolName: def.name, args: params, ...(executionHints ? { executionHints } : {}) })`；`executionHints` 由当前 `ctx?.model` 推导的 `supportsImages`/`imageLimits` 同值构造（与原 `connectorRead` 对齐，§2.3）；
  - 结果用新增纯函数 `actionResultToToolResult(actionResult)` 转换：`status==='executed'` → 取 `actionResult.result`（`toolExecutionResult` 处理 `{ok:false,error}` `isError` 与 images 剥离）；`status ∈ {'denied','failed'}` → `{ok:false, error: actionResult.error ?? { code: actionResult.status==='denied'?'ACTION_DENIED':'ACTION_FAILED', message: actionResult.decision.reason }}`；`status==='ask'|'allowed'` 不应到达 Runtime，若到达按 denied `ACTION_UNEXPECTED_STATUS` fail closed；
  - 不再在 Utility 调 `def.handler`（`ExternalToolDefinition.host==='main'` 已由 `tool-registry.ts:238-240` 强制）。
- `packages/agent-host/src/tool-registry.ts:35-46,273-292`：`RegistryContext` 移除 `propose`/`connectorRead`（最终移除）；`buildPiRuntimeTools` 只传 `requestAction`；`memory-tools.ts:25-32` 已走 `requestAction` 不变。
- `packages/agent-host/src/pi-sdk-runtime.ts:303-338`：删除 `proposeFromTool`/`connectorReadFromTool` 与 `propose`/`connectorRead` 装配；只保留 `requestActionFromTool`；`connectorRead`/`proposal` envelope 协议在 Phase 5 一并退役。
- `packages/agent-host/src/pi-runtime-supervisor.ts` / `ipc.ts:889-909` / `ipc.ts:2992,3118,5904,6158` / `workflow.ts:693`：
  - **Phase 1–4 灰度期（B9）**：保留 `bindProposalRequests`、`workflow.ts:693` `onProposal`、`proposalEnvelope` 与旧 `decideApproval` legacy 执行分支，**仅服务未列入 `P0B_UNIFIED_TOOLS` 的旧模型工具**。在 `ipc.ts` 的 `bindProposalRequests` 与 `workflow.ts` 的 `onProposal` 入口增加 Main 守卫：若 `P0B_UNIFIED_TOOLS.has(request.toolName)`，直接拒绝（`proposal.denied` 元数据 + 结构化 `TOOL_ROUTE_MIGRATED`/`platform.tool-route-migrated`，不提交 Gate）；若工具未在 profile 声明，同样拒绝 `TOOL_NOT_DECLARED`；未迁移且已声明工具的旧 propose 继续走旧链并可回滚。`requestApproval` 失败/校验失败绝不自动回退旧 propose。
  - **Phase 5**：删除 `bindProposalRequests` 注册、`onProposal` 接线、`proposalEnvelope` 与 supervisor proposal 处理（若仍收到直接拒绝 `TOOL_ROUTE_MIGRATED` 并写 `tool.local.unaccounted` 元数据），删除 legacy `decideApproval` 执行分支；删除 `P0B_UNIFIED_TOOLS` 灰度文件与 `unifiedTools` 字段。
- `ipc.ts:818-833` 的 `memory_*` 特判分支：Phase 0 起不再走旧 `handleMemoryToolAction` propose；Win32/有 `actionRouter` 时直接进 `actionRouter.route`；非 win32/无 `actionRouter` 时走 §2.9 `memory-action-gateway`（同样走描述符/`evaluatePolicy`/`executeMemoryToolAction`，无 propose）；Phase 5 清理旧 `handleMemoryToolAction` 导出/`MemoryToolDeps.propose`。
- `workflow.ts:118-135` 的 `broker.route` 拒绝本地工具名逻辑保留为业务提案兜底（防误用），P0b-A5 静态断言按 §4.3 精确覆盖。

### 2.6 workflow tool step 收口与 owner/子集边界（N6）

`apps/desktop/electron/main/workflow.ts:417-530` 的 `runTool` 不再直接调用 `executeDocumentRead`/`runMainKnowledgeSearch`/`tool.handler`/`broker.route(connectorWriteProposal(...))`：

- 新增 Main-only 回调：`WorkflowRunHooks` 增加 `routeAction?: (request: RuntimeActionRequest, owner: { taskId?: string; admission?: TaskAdmissionToken }, allowedTools: ReadonlySet<string>) => Promise<ActionExecutionResult>`；`ipc.ts` 在 `runWorkflow` 调用点传入包装：
  1. `assertTaskOwner(sessionId, { taskId: owner.taskId, admission: owner.admission }, 'action')` 校验 taskId+admission（不只 admission）；
  2. 校验 `allowedTools.has(request.toolName)`（`allowedTools = new Set(workflowRuntimeTools(rt.agentOf(profileId).tools, def))`，即 workflow profile 暴露子集）；越界返回 denied `WORKFLOW_TOOL_NOT_ALLOWED` 并写 `action.denied` 元数据；
  3. 调 `actionRouter.route(request, sessionId, owner.admission)`，返回前后再次 `assertTaskOwner`；`owner.taskId` 与当前 active grant 不一致时拒绝 `TASK_REVOKED`。
- `runTool`（`workflow.ts:417-530`）对**所有** tool step（read 与写/外部）构造 `RuntimeActionRequest { requestId: randomUUID(), toolCallId, toolName, args }` 调 `routeAction`；结果映射：`status==='executed'` → `{ok:true, data: result.result}`，`denied|failed` → `{ok:false, error: result.error}`；保留原 `ok`/`data` 返回形状。
- `workflow.ts:22-24` 的 `allTools` 不再作为执行派发依据；`runTool`（`workflow.ts:428-429`）不因 `allTools.get` 缺失直接返回 UNKNOWN_TOOL，统一交 router 按 profile 声明 + workflow 子集判定。
- `workflowRuntimeTools`（`workflow.ts:534-538`）子集是额外安全边界（router profile 全集 + workflow 子集双层校验）；`workflow.approval`（`workflow.ts:875-885`）仍为业务确认，不属于 tool step。

### 2.7 `decideApproval` 去执行化、业务确认清单与静态可验证边界（B10）

**终态（Phase 5）** `ipc.ts:5420-5628` 的 `sparkii:decideApproval` 只做：

1. `expectedTaskId = broker.ownerTaskId(id)`；按现有逻辑对 `pending` 选 `rt.approvalSubject`（保留 Gate RBAC 高危批准权限校验，`ipc.ts:5428-5436`）；
2. `const out = await rt.gate.decide(id, subject, approved, note, expectedTaskId)`；
3. 若 `!decided || decided.privacyRedacted || decided.status ∉ {approved, denied}` → `broker.decide(out.id,{approved:false,status:'denied'})` 并返回 decided；
4. 若 `approved`：`broker.assertOwner(id)` 失败 → `broker.decide(out.id,{approved:false,status:'denied'})` 并返回带 `execution` 错误的当前 proposal；成功则 `broker.decide(out.id, { approved:true, status:out.status, ...(approvalScope?{approvalScope}:{}) })`；
5. 若 `denied` → `broker.decide(out.id,{approved:false,status:'denied', ...(approvalScope?{approvalScope}:{})})`；
6. 返回 `out`/current canonical proposal；**终态不再**弹保存对话框、不再 `updateApprovedPayload`、不再 `CapabilityGateway.issue/execute`、不再 `rt.executor.execute`、不再做合同 fence 执行。

**Phase 0–4 过渡例外（B9）**：`decideApproval` 对 `auditMode:'business-proposal'` 以及 tool 属于 `P0B_UNIFIED_TOOLS` 的 proposal 立即跳过执行；对未迁移 legacy 模型 propose（`auditMode !== 'business-proposal'` 且不在灰度集合）保留现有执行分支，保证灰度期间旧通道可用/可回滚。该临时分支必须有测试锁定「business-proposal 与已迁移工具绝不进入」；Phase 5 删除后 P0b-A6 终态断言生效。

**保留 `broker.route` 的业务人工确认例外清单（固定 3 项；不含 broker 内部 `broker.request`）**：

| 保留路径 | 代码位置 | 契约 |
| --- | --- | --- |
| `workflow.approval` 业务人工步骤 | `workflow.ts:875-885`（`requestApproval`） | 继续 `broker.route(auditMode:'business-proposal')`；人工确认结果回 workflow loop；不触发模型工具执行，不写 `action.*`；`decideApproval` 仅 `gate.decide + broker.decide`。 |
| 渲染层 `requestExportReport` | `ipc.ts:4809-4844`；preload `apps/desktop/electron/preload/api-types.ts:911`、`apps/desktop/electron/preload/api.ts:98`；调用方 `apps/desktop/src/App.tsx:880` | 保留 `broker.route(auditMode:'business-proposal')` 的 Gate 审批 UI；**在构造 proposal 前从 renderer `summary` 删除 `path` 键**（只保留 title/sections/format 等展示/内容字段，完全丢弃 renderer path），`requestExportBindSavePath` 强制调用 `resolveExportPath` 保存框且忽略任何 `proposal.payload.path`（§2.8.2）；`broker.route` 返回 approved 后取 `rt.gate.get(d.proposalId)` 的 canonical approved proposal，显式调用 `connectorActionExecutor.executeApprovedExport({ proposal, action: buildBusinessAction(proposal, grant), grant, auditMode:'business-proposal', audit, state: executionStatePort, assertOwner, bindSavePath: requestExportBindSavePath })`；**状态转换（executor/`fail`/`complete`）、provenance、错误码均由 executor 完成，handler 只根据返回结果写 error-store/追加 `report_exported`**；成功后追加 `report_exported` workflow entry（`ipc.ts:4830-4836` 保留）并返回 `{ok:true, approved:true}`；`ConnectorExportResult.ok===false` 时写 `rt.errors`、不写 `report_exported`、返回 `{ok:false, approved:false, error:{code,message}}`；全程不写任何 `action.*`；二次确认新建 `parentProposalId` 关联 Gate proposal（§2.2.4/§2.8.2）。 |
| `ContractExportService` 合同导出 | `ipc.ts:6308-6344`；`apps/desktop/electron/main/contract-review/export-service.ts:592-700`；`apps/desktop/electron/main/contract-review/export-ipc.ts:14-28` | 保留 `broker.route(auditMode:'business-proposal')`；`startSessionTask` 的 grant 必须保持到执行完成（`deps.propose` 返回执行上下文，`finally` 只在 executor 返回后调一次 `release()` revoke task；N13）；批准后由 `ContractExportService` 调用共享 `connectorExecutor.executeApprovedExport`（`auditMode:'business-proposal'`，`bindSavePath: contractBindSavePath`，`action: buildBusinessAction(proposal, grant)`，`grant`，`audit`，`state: executionStatePort`，`assertOwner`）；`contractBindSavePath` 无保存对话框，先执行 `verifyContractExportWorkspaceTarget`（保留 `contractExportFence`、payload/path 篡改校验、工作区/output/contract-review 固定目录约束），再做 `authorizeTarget`/硬拒绝/高危/覆盖/CAS；**状态/provenance 由 executor 完成**；执行后 `ContractExportService` 只校验 stat、写 `export-log.json` 并按返回映射错误；全程不写 `action.*`；错误映射见 §2.8.2。 |

**不是例外**：`workflow.ts:516-529` workflow tool step 改走 §2.6；`ipc.ts:889-909` Runtime `proposal` 通道、`workflow.ts:693` workflow runtime `onProposal`、`ipc.ts:829` memory propose 在 Phase 5 全部移除（Phase 1–4 仅未迁移工具保留且带守卫）；`pi-runtime-tools.ts:157` 非 read propose 分支 Phase 5 移除。

**静态断言可落地拆分（B10/R2-B9）**：新增 `apps/desktop/test/p0b-architecture.test.ts` 使用 TypeScript AST/精确源码扫描，分开断言：
1. `broker.route(` 调用点仅允许 `workflow.ts` 内 `requestApproval`（workflow.approval）、`ipc.ts` 内 `sparkii:requestExportReport` 回调、`ipc.ts` 内 `ContractExportService` 配置的 `propose` 回调三处；排除 `createBroker` 内部 `route` 方法定义与 `broker.request` 调用；
2. `rt.gate.submit(` 调用点只允许在 `workflow.ts` 的 `createBroker.request` 内部一处（`workflow.ts:78`）；
3. `broker.request(` 外部调用点白名单固定 4 类（P0b-A5 与此一致）：① `ipc.ts` 的 actionRouter `requestApproval`（engine ask，`:662`）；② `apps/desktop/electron/main/security/connector-action-executor.ts` 导出的共享 `requestSecondaryExportConfirmation` helper（唯一调用 `broker.request` 实现二次确认，被 `mainBindSavePath`/`requestExportBindSavePath` 共用；不在两个 bind 回调内重复直接调用）；③ `workflow.ts` `createBroker.request` 内部定义/调用 `this.request`（业务 `broker.route` 调用）；④ 测试文件中的 mock/断言。测试按文件 + 函数/导出名 AST 白名单匹配而非全局字符串；若 `requestSecondaryExportConfirmation` 缺位或 `mainBindSavePath` 绕过 helper 直接调 `broker.request` 则红。
4. Phase 5 追加断言 `P0B_UNIFIED_TOOLS`/`bindProposalRequests`/`onProposal`/legacy 分支均不存在。

### 2.8 `report.export` 保存路径全流程

#### 2.8.1 模型工具路径（`auditMode:'engine-action'`，P0b-A1/A12）

1. 模型调用 `report.export`（参数只有 `title`/`content`/`sections`/`format`，模型规范无 `path`）→ `RuntimeActionRequest` → router → normalizer `deferredTarget` 生成 `{kind:'connector', value:'report.export', scope:'external'}`；**normalize 从 payload 删除 `path` 键**（若模型伪造额外 `path`，忽略且不进入 payloadHash）；`action.payload` 为剩余参数，`payloadHash` 为其 canonical hash。
2. 引擎按 `human_required` ask（`platform.human-required`）→ 用户批准（一次/本会话允许此工具可选）；engine 写 `action.ask` + `action.approved`（`auditMode:'engine-action'`，Gate 不写 `proposal.*`）。
3. Router 调 `connectorActionExecutor.executeApprovedExport({ proposal: canonicalProposal P1, action: A0canonical, grant, admission: context.admission, auditMode:'engine-action', audit, state: executionStatePort, assertOwner: context.assertOwner, bindSavePath: mainBindSavePath })`（`assertOwner` 来自 Router context）；`mainBindSavePath` 由 Main 注入并完成下列步骤（以 §2.2.4 身份链为准；二次确认统一调用 `requestSecondaryExportConfirmation`）：
   1. **保存对话框**：调 `resolveExportPath`（`apps/desktop/electron/main/export-path.ts:6-16`，`ipc.ts:27` 导入；保留 `SPARKII_E2E_EXPORT_DIR` 测试钩子）；用户取消 → `{ok:false,error:{code:'EXPORT_PATH_CANCELED',...}, kind:'post-approval-cancel', audited:true}`；`audit.engineAction` 写唯一一条 `action.denied`（ruleId `report.export.path-canceled`，actionId A0，action 为绑定前 A0），不写文件、不写 `report_exported`；若 `audit.engineAction` 抛错则返回 `AUDIT_FAILED`、`kind:'audit-failed'`、`audited:false`。
   2. **对话框等待期失效（N10/R2-B4）**：对话框返回后先 `request.assertOwner()`（即 router context.assertOwner，校验 lifecycle/owner/admission/origin）与 grant 过期检查；若 owner/task 已撤销/超时，返回 `{ok:false,error:{code:'TASK_REVOKED',...}, kind:'task-revoked', audited:true}` 并写 `action.denied`（rule `task-grant.revoked`），不执行；不静默用旧路径。
   2b. **高危/覆盖二次确认（P2）owner 校验**：`requestSecondaryExportConfirmation` 调 `broker.request(proposal, { sessionId, profileId, taskId: grant.taskId, admission }, assertOwner)`；若等待期间 task/admission 被替换，`assertOwner`/`ownerActive` 失败取消审批，返回 `kind:'task-revoked'`，不执行。
   3. **路径分类/canonical 校验**：对真实路径调用 `actionNormalizer.authorizeTarget(rawPath, grant)`（`classifyPath`：canonical/reparse/hardlink/根/`.sparkii`/凭据段名/高危/信任目录/workspace/input/scratch/external/high-risk）。
   4. **硬拒绝与只读 scope（B3）**：拒绝条件 = `scope === 'critical' || scope === 'input' || hardDenyReason !== undefined || trustAnchor === true`；其中 `scope==='input'` 返回 `TARGET_DENIED`（ruleId `workspace.input-readonly`，只读输入不可写），其他硬拒绝返回 `TARGET_DENIED`（ruleId `report.export.target-denied`）；允许写 scope 白名单固定为 `{'workspace','scratch','trusted','external','high-risk'}`，不在白名单一律 `TARGET_DENIED`。写唯一一条 `action.denied`（audit port），不写文件、原字节不变。
   5. **旧文件摘要/预览**：若 `probe` 显示目标已存在且为文件，生成旧文件大小、sha256、文本前 20 行预览（与 `buildApprovalPreview` 对 `fs.write` 的 `apps/desktop/electron/main/security/approval-preview.ts:22-49` 同口径；`highRiskReason==='credentials'` 不输出正文行）；用户可见确认卡包含摘要/预览。
   6. **二次确认**（高危或覆盖已有文件），均经 §2.2.4 新建 pending Gate proposal（engine：`P2` 带 `parentActionId=A0`/`parentProposalId=P1.id`；business：`P2` 带 `parentProposalId=P1.id`）：
      - 命中高危（`scope==='high-risk'` 或 `highRiskReason` 非空）→ 新提高危确认（`platform.high-risk-confirm`，`HighRiskApprovalDialog` 红色警示+两次点击，无「本会话允许」「信任此目录」；`memoryEligible:null`；预览含目标路径+旧文件摘要）；通过写 `action.ask`+`action.approved`，拒绝/超时/取消写 `action.ask`+`action.denied` 并返回 `EXPORT_HIGH_RISK_DENIED`（kind `post-approval-cancel`/`pending-denied` 按实际状态），不写文件。
      - 普通覆盖已有文件非高危 → 普通确认（`ApprovalCard` + 旧文件摘要/预览；ruleId `report.export.overwrite-confirm`）；取消返回 `EXPORT_OVERWRITE_CANCELLED` 并写 `action.ask`+`action.denied`。
      - 目标不存在且非高危 → 跳过二次确认。
   7. **CAS 绑定 canonical path**：`boundPayload = {...A0.payload, path: canonicalPath}`；对获批 canonical proposal 调用 `gate.updateApprovedPayload(proposal, boundPayload)`；要求返回非 undefined 且 `payloadHash===hashPayload(boundPayload)`，否则返回 `APPROVAL_INVALIDATED`（kind `validation-failed`）并写 `action.denied`（rule `approval.invalidated`），不写。
   8. 构造 `approvedAction`（engine：`id=A0`、payload/hash/risk/resources 见 §2.2.4；business：`id=canonicalProposal.id`）与新的 Main-only `ExecutionAuthorization`；返回 `{ok:true, canonicalPath, approvedAction, canonicalProposal, authorization}`。
4. `executeApprovedExport` 收到绑定结果后：再次按 §2.2.4 校验身份链/auth；`request.assertOwner()`；`capabilityGateway.issue(approvedAction, grant)`（`capability-gateway.ts:50-84`；`approvedAction.externalEffect==='connector'` 由描述符保证）→ `capabilityGateway.execute`（`:120-135`）内执行：
   1. 执行前 `pathProbe.inspect(canonicalPath)` + 父目录身份复核 identity/parent/reparse/hardlink/`.sparkii`/scope 仍合法；目标变化 → 失败 `TARGET_CHANGED`/`TARGET_DENIED`；
   2. 目标已存在 → `backupExistingFile({dataDir, sessionId, actionId: approvedAction.id, canonicalPath})`（`workspace-backup.ts:29-51`）；失败 `BACKUP_FAILED`，原文件字节不变；
   3. 生成 Buffer：新增 `renderReportOutput(args): Promise<Buffer>` 从 `packages/connectors/src/report/index.ts:62-75` 拆出（`content` base64 优先，否则 `buildReportDocx`）；共享执行器直接调它；`reportConnector` 的旧直写 handler 仅在 Phase 0–4 供未迁移 legacy 分支使用，Phase 5 改为返回 `{ok:false,error:{code:'CONNECTOR_HANDLER_RETIRED',...}}` 并从 `apps/desktop/electron/main/connector-registry.ts` 注册中移除（N12）；
   4. 用共享 `atomic-file.ts` 新增 `atomicWriteBytes(target, buffer, opts)`（与 `atomicWriteText` 同一 `.<basename>.sparkii-<uuid>.tmp` → write → fsync → rename，失败清理、原文件不变；`atomic-file.ts:20-71` 泛化）同目录原子替换；失败 `ATOMIC_WRITE_FAILED`/`IO_FAILED`，原文件不变；
   5. 成功 engine 路径不再追加 `action.approved`/`action.executed`；`executeApprovedExport` 返回 `{ok:true, path: canonicalPath, ...(backupPath?{backupPath}:{}), canonicalProposalId: P_exec.id}`（由 router/executor 映射为工具结果 `data`）。
5. 失败审计与返回（engine 路径，全部经 `audit.engineAction`，不写 `connector.export.failed`）：取消/拒绝/硬拒绝/input 拒绝/覆盖取消/高危拒绝/CAS 失效/任务撤销 → 一条 `action.denied`；备份/原子写/目标变化/授权失效/IO 失败 → 一条 `action.failed`；`audited:true` 防 Router 重复写；`audit.engineAction` 抛错返回 `{ok:false,error:{code:'AUDIT_FAILED',...},kind:'audit-failed',audited:false}` 且 Router 不再重写；每条事件带 actionId=A0（二次/绑定/终态事件 `event.action` 为绑定后 action 形状，N17）、ruleId、payloadHash、scope、risk、session/task，不含正文/base64；失败结果均携带 `kind`/`audited`/`canonicalProposalId?`（R2-B2）。

#### 2.8.2 渲染层业务路径与合同导出（`auditMode:'business-proposal'`，P0b-A7/A8/N9/N11）

- **`sparkii:requestExportReport`（B12）**：
  - handler 收到 `summary` 后先做展示字段白名单/清洗：`const safeSummary = {...summary}; delete safeSummary.path;`（`path` 绝不进入 proposal payload、audit、workflow entry 或保存框逻辑）；`connectorWriteProposal('report.export', safeSummary, { requestId: randomUUID(), risk:'write' })`；`broker.route(auditMode:'business-proposal')` 保留 Gate 业务审批 UI。
  - `broker.route` 返回（`decideApproval` 只做 gate.decide+broker.decide）后，若 `d.approved`：取 `const proposal = rt.gate.get(d.proposalId)` 的 canonical approved proposal（要求 `rt.gate.isApprovedExecutable(proposal)` 为真，否则返回 `APPROVAL_INVALIDATED`）；调用 `connectorActionExecutor.executeApprovedExport({ proposal, action: buildBusinessAction(proposal, grant), grant, admission, auditMode:'business-proposal', audit, state: executionStatePort, assertOwner, bindSavePath: requestExportBindSavePath })`；`state` 由 `ipc.ts` 用 `ApprovalGate` 构造（§2.2.4）。`requestExportBindSavePath` **强制调用 `resolveExportPath` 保存对话框**（即使 `proposal.payload` 含 `path` 也忽略），然后按 §2.2.4/§2.8.1 步骤 3–8 做分类/硬拒绝（含 input 只读）/高危/覆盖二次确认（新建 `parentProposalId` 关联 Gate proposal，继承 `timeoutMs/preview/risk`）/CAS，返回 `canonicalProposal`、`approvedAction`、`authorization`。
  - 初始审批未通过（`broker.route` 返回 `d.approved===false`，状态 `denied`/`expired`）：Gate 已写 `proposal.denied`/`proposal.expired`；handler 只写一次 `execution.blocked` provenance + `rt.errors` error-store，返回 `{ok:false, approved:false, error:{code: d.status==='expired' ? 'EXPORT_APPROVAL_EXPIRED' : 'EXPORT_DENIED', message}}`，不写 `report_exported`，不重复写 `proposal.denied/expired`（N11）。
  - 成功：**executor 内部**调 `request.state.completeExecution(P_exec)` 写 `proposal.executed`，并写 `audit.businessProvenance({type:'connector.export.completed',...})`；返回 `{ok:true,path,backupPath?,canonicalProposalId:P_exec.id}`；handler 只追加 `report_exported` entry（`ipc.ts:4830-4836` 保留，使用 `safeSummary`）并返回 `{ok:true, approved:true}`。全程不写 `action.*`。
  - 失败/取消/超时：按 §2.2.4 状态语义与 §5.1 表格由 **executor** 调用 `state.failExecution`/`state.completeExecution` 并写 `execution.blocked`/`connector.export.failed`（每类一次）；handler 只根据 `ConnectorExportResult` 的 `kind/audited/canonicalProposalId` 写 `rt.errors` error-store、不写 `report_exported`、返回 `{ok:false,approved:false,error}`；Gate 写对应 `proposal.failed`/`proposal.denied`/`proposal.expired`/`proposal.cancelled`；**N11 去重**：初始 P1 仍 pending 被拒/超时/取消已由 Gate 写 `proposal.denied/expired/cancelled`，handler 不再写第二次 `proposal.*`，只补 `execution.blocked` + error-store；二次确认 P2 pending 被拒/超时/取消由 Gate 写 P2，P1 保持 approved，executor 只补一次 `execution.blocked`；`AUDIT_FAILED` 时返回 `{ok:false,approved:false,error:{code:'AUDIT_FAILED'}}`，写 error-store，不重复审计。
  - 类型更新：`apps/desktop/electron/preload/api-types.ts:911`、`apps/desktop/electron/preload/api.ts:98` 返回 `Promise<{ ok:boolean; approved:boolean; error?:{code:string;message:string} }>`；`apps/desktop/src/App.tsx:880` 在 `res.ok===false` 显示 `res.error.message`（现有 error/toast 通道），不按成功处理。
- **业务保存框/审批等待 owner 失效（N10/R2-B4）**：`requestExportBindSavePath` 在保存对话框返回后、每次二次确认返回后、CAS 前均执行 `assertOwner()` + `gate.isApprovedExecutable` 状态校验（含 `privacyRedacted`/`containsValue`）；任一步 owner/task 撤销或隐私脱敏 → 不发 lease、不写文件，返回 `{ok:false,error:{code:'TASK_REVOKED',...},kind:'task-revoked',audited:false,canonicalProposalId:P_exec.id}`，由 executor 调 `state.failExecution(P_exec,'task-revoked')` 写 `proposal.failed` 并写 `execution.blocked` 一次；若二次确认 `P2` pending 期间 owner 失效，`P2` 保持 pending 交由 Gate/任务撤销取消（`cancelTask`/`cancelSession` 写 `proposal.cancelled`/`denied`），executor 返回 `{ok:false,error:{code:'TASK_REVOKED',...},kind:'pending-cancelled'|'task-revoked',audited:false}` 并写 `execution.blocked` 一次，P1 保持 approved。
- **`ContractExportService`（N9）**：
  - 修改 `apps/desktop/electron/main/contract-review/export-service.ts` 与 `ipc.ts:6308-6344`：`ContractExportServiceDeps.propose` 成功后返回 `{ decision, proposal?: Proposal, action?: SecurityAction, grant?: TaskGrant, state?: ConnectorExecutionStatePort, assertOwner?: () => void, admission?: string, release?: () => Promise<void> }`（Main 注入；测试可 mock）；`runExport` 在 `decision.approved` 后要求上下文齐全并调共享 `connectorExecutor.executeApprovedExport({ proposal, action: action ?? buildBusinessAction(proposal, grant), grant, admission, auditMode:'business-proposal', audit, state, assertOwner, bindSavePath: contractBindSavePath })`；executor 内部完成所有 Gate 状态/错误码，执行完成（无论成功/失败）在 `finally` 只调一次 `release()` revoke task（N13 测试断言）；`contractBindSavePath` 先执行 `verifyContractExportWorkspaceTarget`（保留 `contractExportFence`、payload/path 篡改校验、当前 session workspace canonical 对比、固定 `output/contract-review/` 目录，`export-service.ts:334-390`），再 `authorizeTarget` 分类/硬拒绝（含 input）/高危/覆盖/CAS/CAS 后返回；合同导出路径由 Main 固定生成，不接收 renderer path（`apps/desktop/electron/main/contract-review/export-ipc.ts:14-28` 仅 `{sessionId,reviewId,kind,fileName}`），无保存对话框；
  - 成功：executor 内部 `completeExecution(P_exec)` 写 `proposal.executed` + `businessProvenance('connector.export.completed')`；`ContractExportService` 只保留 `stat` 校验、`export-log.json` 成功/失败记录；失败：executor 调 `failExecution(P_exec)`（或 pending P2 Gate denied/expired）并写 `execution.blocked`/`connector.export.failed`，`ContractExportService` 只按返回错误映射到 `ContractExportResult`（保留 `retryable`）：
    | ConnectorExportErrorCode | ContractExportResult code | retryable |
    | --- | --- | --- |
    | `EXPORT_PATH_CANCELED`（合同路径不会触发） | `EXPORT_DENIED` | true |
    | `EXPORT_HIGH_RISK_DENIED` / `EXPORT_OVERWRITE_CANCELLED` | `EXPORT_DENIED` | true |
    | `TARGET_DENIED` / `TARGET_CHANGED` | `EXPORT_WORKSPACE_CHANGED`（若检测到 workspace 变更）否则 `EXPORT_TARGET_INVALID` | false |
    | `BACKUP_FAILED` / `ATOMIC_WRITE_FAILED` / `IO_FAILED` | `EXPORT_WRITE_FAILED` | true |
    | `APPROVAL_INVALIDATED` / `AUTHORIZATION_INVALID` / `PAYLOAD_CHANGED` / `HIGH_RISK_UNAPPROVED` / `TASK_REVOKED` / `AUDIT_FAILED` | `EXPORT_FAILED` | true |
    | 校验/日志/数据错误 | 既有 `EXPORT_*`（`export-service.ts:624-700` 映射保留） | 按既有 |
  - 修改文件清单补齐 `apps/desktop/electron/main/contract-review/export-service.ts`（§6/§4.2）。

### 2.9 记忆工具（`memory_remember` / `memory_search` / `memory_forget`）与跨平台（B6/B7/N14）

- 工具定义 `packages/agent-host/src/memory-tools.ts:10-102` 已通过 `requestAction` 发请求；P0b 改 Main：
  - `apps/desktop/electron/main/ipc.ts:818-833` 的旧 `memory_*` 特判删除；有 `actionRouter`（win32/安全装配）时 `memory_*` 走 `actionRouter.route`；
  - **非 win32/`!rt.security` 兼容（B7/R2-B10/B11）**：新增 Main-only 轻量 `apps/desktop/electron/main/security/memory-action-gateway.ts`，`ipc.ts` 在 `actionRouter` 不可用且 `request.toolName.startsWith('memory_')` 时调用；内部复用 `PLATFORM_MEMORY_DESCRIPTORS`/`createActionNormalizer`/`evaluatePolicy`/`executeMemoryToolAction`/共享审计与审批校验 helper，**完整参数、resolver、合成的 TaskGrant、审批校验、broker meta 与失败映射见本节下方「非 win32 轻量 gateway 完整契约」**；其他非 memory 工具维持 `platform.security-unavailable`。
  - `profile.tools` 声明校验的 declared 集合在 `memoryEnabledFor(profileId) && rt.memory?.getSettings().enabled === true` 时并入 `['memory_remember','memory_search','memory_forget']`（`ipc.ts:1985,2003`、`saddle.ts:7,20` 同源），否则未声明拒绝；memory gateway 同规则。
  - `memory_remember`/`memory_search`：策略 allow `platform.trusted-memory`（0 ask、不写 `action.allowed`）；执行器调用 `executeMemoryToolAction` 写记忆/检索，保留 `memory.remember`/`memory.search` provenance（`apps/desktop/electron/main/memory/tools.ts:59-74,114-122`，query 仅 length+sha256）；memory 关闭/agent 校验失败仍拒绝。审计行 `scope:'plugin'`、`capability:'memory.read'|'memory.write'`（§2.3 auditScopeOf）。
  - `memory_forget`（B6）：descriptor 归一化已绑定 hitIds+hitDigest（§2.2.2），命中为空时 allow（`noopReason:'memory-forget-empty'`，流程固定返回 `{ok:false, reason:'未找到匹配的记忆'}`，不弹审批且不受 `requireApproval` 影响）；命中非空时 `human_required` + `risk:'high-risk'` → `platform.high-risk-confirm`（`HighRiskApprovalDialog` 红色警示+两次点击，无「本会话允许」「信任此目录」）；`requestApproval` 读取 `action.presentation.previewLines`（命中行 `- <id> <text>`，已截断/脱敏）和 `summary` 展示；批准后 `executeMemoryToolAction` 必须：
    1. 重新按 query 搜索相同 `{limit:5, includeHistory:true, kind==='memory'}`，取当前命中并按 id 排序，计算当前 `hitDigest`；
    2. 要求 `currentIds` 与 `action.payload.hitIds` 完全一致且 `currentDigest === action.payload.hitDigest`；不一致则不删除任何条目，返回 `failure {decision:'failed',code:'MEMORY_TARGETS_CHANGED',ruleId:'memory.targets-changed',audited:false}`（N9：Router/gateway 写 `action.failed`，同时先写 `memory.forget` failed provenance（仅 query hash/digest 元数据，无正文），模型提示重新请求）；
    3. 逐条 `assertOwner()` 后删除 `hitIds` 中仍存在的条目；任何 owner 变化中途失败不继续并保留已删结果由 `memory.forget` provenance 记录（R8 语义保留）；`memory.forget` provenance 只记 `removed` 数/query hash，无正文。
- `apps/desktop/electron/main/memory/tools.ts` 重构：删除 `MemoryToolDeps.propose`/`proposalOf`（`:12-20`）；导出 `executeMemoryToolAction(request, deps)`（纯执行，入参 `{service, audit, actor, sessionId, profileId, workspacePath, workspaceKind, assertOwner}`；`request` 为 engine 绑定后的 `RuntimeActionRequest`/`SecurityAction` payload，含 `hitIds/hitDigest`；返回 `ConnectorExecutionOutcome` 见 §2.4/N9）；`MemoryToolDeps` 不再依赖 Proposal/ProposalDecision。`MemoryService` 内部自动提炼/整合走平台内部槽位，不属于模型工具 action，不变。
- **非 win32 轻量 gateway 完整契约（R2-B10/B11/N7/N8/N18）**：
  - `createMemoryActionGateway({ memoryEnabledFor, profilePolicyOf, memory, audit, broker, subject, profileOf, resolveMemoryForgetTargets, ownerAssert })` **必须注入 `resolveMemoryForgetTargets`**（与 `runtime.ts` 同源：`query => rt.memory.store.search(query,{limit:5,includeHistory:true}).filter(kind==='memory')`）并传给 `createActionNormalizer`；缺少 resolver 时 `createActionNormalizer` 构造期抛错 fail closed。
  - gateway 每次请求构造完整 Main synthetic `TaskGrant`（N8）：`{ taskId:'memory:'+sessionId, sessionId, agentId:profileId, profileId, actorId:subject.userId, unattended:false, planMode:'execute', permissionMode:'ask', workspaceRoot:'', workspaceIdentity:'memory', inputRoots:[], scratchRoot:'', networkDomains:[], externalCapabilities:[], createdAt:now, expiresAt: now + Math.max(60_000, profilePolicy.timeoutMs + 60_000) }`（N7：过期覆盖等待审批的 profile timeout，批准后执行器不再二次校验 synthetic grant 过期，只校验 owner/origin/proposal）；`profilePolicyOf` 缺失/未知 profile 时 `platformReady=false`（不默认放行）；`evaluatePolicy` 的 `platformReady = memoryEnabledFor(profileId) && rt.memory?.getSettings().enabled===true && profilePolicy存在`；request 仍受 profile declared 校验（profile `tools` + memory enabled），未声明/关闭返回 `TOOL_NOT_DECLARED`/`MEMORY_DISABLED`。
  - **gateway 共用审批/审计 helper**：从 `apps/desktop/electron/main/security/action-audit.ts` 使用同一 `auditActionDecision`/`auditScopeOf`/`ZERO_AUDIT_ALLOW_RULES`；从新 `apps/desktop/electron/main/security/approval-settlement.ts`（或 `runtime-action-router.ts` 导出 helper）复用 `validateEngineApproval(proposal, action, outcome)`：校验 `proposal.status==='approved'`、`!privacyRedacted`、`!audit.containsValue(proposal)`、`requestId===action.id`、`executionMode==='caller'`、`auditMode==='engine-action'`、`toolName/session/profile/payloadHash/risk` 一致、无 `parentActionId`；对 `approvalScope` 仅接受 `'once'`（`synthetic memory` 不走 `session`/`trust-dir`；high-risk/requireApproval `memoryEligible:null`，传入 `session`/`trust-dir` 返回 `INVALID_APPROVAL_SCOPE` 且写 `action.denied`）。ask/approved/denied 审计严格按 router 同一序列（ask 失败不弹窗 `AUDIT_FAILED`；approved 审计失败不执行并写 denied）；bail out 返回对应 `ActionExecutionResult`。
  - **broker meta 形状（R2-B11）**：gateway 对 high-risk/requireApproval ask 调 `broker.request(proposal, { sessionId, profileId }, ownerAssert)`，**meta 不包含 synthetic taskId/admission**（当前非 win32 `rt.security` 为 undefined，`ownerActive` 对 `meta.taskId` 非空会拿 `taskLifecycle.active(...)` 比较而拒；Gate proposal.taskId 为 undefined），`assertBinding` 用 `ownerAssert` 保留 origin/client/lease 校验；`decideApproval` 的 `broker.assertOwner` 对此 resolver 仅走 `bindingActive(ownerAssert)`。完整非 win32 `memory_forget` 审批流（broker.request → 用户 approve → decideApproval gate.decide+broker.decide → gateway 校验 proposal → executeMemoryToolAction）列入 P0b-A11，防止实现在 `ownerActive` 处卡死。
  - gateway 执行 `executeMemoryToolAction` 后按 `ConnectorExecutionOutcome` 映射：`result` → executed；`failure` → 写唯一一条 `action.denied`/`action.failed`（`audited:false`→写，写失败 `AUDIT_FAILED` fail closed）并返回对应 `ActionExecutionResult`。
- 回归测试覆盖非 win32：`memory-unified-approval.test.ts` 构造无 `rt.security`（或无 `actionRouter`）场景，验证 gateway 的 remember/search allow、forget 高危 ask + 命中绑定 + hitIds/digest 变化 `MEMORY_TARGETS_CHANGED` 零删除 + 完整 decideApproval 审批链路、拒绝不删、`session`/`trust-dir` scope 被拒 `INVALID_APPROVAL_SCOPE`、memory 关闭/未声明拒绝、owner 变化、synthetic grant 超时等待（profile timeout 300s 跨过 synthetic 60s 不误拒；实际实现使用 timeout+60s）、审计 scope/capability plugin；win32 主 router 路径同断言。

### 2.10 `requireApproval` 取舍、`profile-policy` 与 `approval.yaml` 精简（B11/N13）

- **采用方案甲**：`requireApproval` 定义为「在平台默认 allow 之上追加 ask」的 profile 收紧项；基础规则（含 `human_required` 直接 ask）先执行，`requireApproval` 只叠加在基础 allow 之后。当前 `policy.ts:198-209` 已按方案甲实现；P0b 保持该语义，不采用方案乙（不删除字段）；生产配置不得写与 `human_required` 重复的死项。
- **`profile-policy.ts`（B11）**：`apps/desktop/electron/main/security/profile-policy.ts:5-7` 的 `CAPABILITIES` 改为派生自 `packages/approval/src/security/types.ts` 导出的 `CAPABILITY_KINDS`（包含 `fs.read/fs.write/process.exec/net.connect/connector.invoke/task.delegate/memory.read/memory.write`），不再手写遗漏；`normalizeEntries` 允许 `CapabilityKind` 或**全局描述符已登记的工具名**（`normalizeProfilePolicy` 收到的 `descriptors` 全集；不要求当前 profile 声明，保持 P0/P1 既有语义，见 N13）；未知条目抛 `ProfilePolicyError('unknown requireApproval entry: ...')`；`timeoutMs` 非正/非有限抛错；同一 cap/tool 去重并保留首次拼写。测试：`requireApproval:['memory.read','memory.write']` 被规范化接受并在 `evaluatePolicy` 中将对应 allow 升级为 `ask profile.require-approval`（`memoryEligible:null`）；未知 `tender.undeclared` 仍拒绝。
- 当前 main 上 6 个 profile 的 `security/approval.yaml` 已经全部是 `requireApproval: []` + `timeoutMs: 300000`，`packages/config/src/schema.ts:57-65` 只解析这两项；P0b 保持数值不变，退役字段 `autoApprove`、`highRiskDoubleConfirm`、`defaultPermissionMode`、`allowedPermissionModes`、`workspaceBoundary`、`mode` 继续忽略；重写 `apps/desktop/agents/bid-writing/security/approval.yaml:1-11` 注释为统一引擎/高危/保存路径口径。
- 可红断言：临时 profile `requireApproval:['read']` 时工作区内 `read` 为 ask（`profile.require-approval`、`memoryEligible:null`），删除条目恢复 allow；`externalToolDescriptors` 非 read 仍 `approval_class:'human_required'` ask；6 个 profile `approval.yaml` 键集仅两项且 `requireApproval` 全 `[]`；`requireApproval:['memory.write']` 合法且生效；退役字段忽略。

### 2.11 未在 profile 声明的工具拒绝与兼容模式（B13/N6/N13）

- `RuntimeActionRouterOptions` 新增 **可选** `declaredToolsOf?(profileId: string): ReadonlySet<string>`（`runtime-action-router.ts:41-80`）；`route` 第 0 步若提供则执行校验，未声明返回 `status:'denied', decision:{decision:'deny', ruleId:'profile.tool-not-declared', reason:'工具未在当前 Profile 的 tools 中声明'}, error:{code:'TOOL_NOT_DECLARED', message:...}`，并写一条 `action.denied` 元数据（`resource: request.toolName, sessionId, taskId, ruleId:'profile.tool-not-declared', decision:'denied', capability:'unknown', scope:'system'`，无正文），不 normalize/不 probe/不执行。
- **缺省兼容（B13）**：`declaredToolsOf` 缺省时 router 进入 `declared-check-compat` 模式（不拦截），仅用于现有 P0/P1 测试 harness 与 legacy 迁移兼容；生产 `ipc.ts` 构造 actionRouter 必须显式传入：
  `declaredToolsOf: (profileId) => new Set([...rt.agentOf(profileId).tools.map(t=>t.toLowerCase()), ...(memoryEnabledFor(profileId) && rt.memory?.getSettings().enabled ? ['memory_remember','memory_search','memory_forget'] : [])])`
  静态测试断言生产 `ipc.ts` 传了该 option；若 `declaredToolsOf` 返回空集合则全部工具被拒（fail closed）。`memory-action-gateway` 也执行相同 declared 校验（无兼容缺省）。现有 `apps/desktop/test/runtime-action-router.test.ts`、`approval-p0-acceptance.test.ts`、`audit-p1-acceptance.test.ts` harness 无需改断言/无需补 option 仍通过（§4.2 明列）。`handleConnectorRead`（`ipc.ts:2593-2600`）旧外部读声明检查保留为 defense-in-depth（Phase 5 随桥退役或保留同源检查）。
- workflow 子集见 §2.6（profile 全集 + workflow `workflowRuntimeTools` 子集双层）。`requireApproval` 的「全局已知工具」与「profile 声明」区别见 §2.10/N13。

## 3. 各 profile 纳入细则

### 3.1 tender-radar（16 工具）

| 工具 | 声明（`packages/connectors/src/tender-radar/tools.ts` 行） | P0b capability / 资源 / 策略 | 执行器与保留守卫 |
| --- | --- | --- | --- |
| `tender.search` | `:16-33` read | connector.invoke / 固定 connector 资源 external / auto read → allow `platform.connector-read`（0 ask） | `executeConnectorRead` → `externalServices.invokeTool`；保留 role/team 校验与 `sessionPromptGuard` 前置/读后校验；0 `action.allowed` |
| `tender.get` | `:35-40` read | connector.invoke / `connector-target:targetTenderId` external / auto read → allow（0 ask） | 同上；`teamTarget`/角色校验、privacy=team 保留 |
| `analysis.get` | `:42-47` read | 同上 | 同上；analysis/target 绑定校验保留 |
| `news.list` | `:49-54` read | 固定 connector 资源 external / auto read → allow（0 ask） | 同上 |
| `sources.health` | `:56-61` read | 同上 | 同上 |
| `knowledge.search` | `apps/desktop/agents/tender-radar/agent/tools.yaml:7`（平台 `PLATFORM_CONNECTOR_DESCRIPTORS` 的 `knowledge.search`，不属于 `tender-radar/tools.ts` 外部声明） | connector.invoke / 固定 connector 资源 external / auto read → allow（0 ask） | `executeConnectorRead` → `runMainKnowledgeSearch`（保留知识后端/会话选择/provenance），不经过 tender 远端服务 |
| `personal.notes.get` | `:118-128` local read | connector.invoke / `connector-target:targetTenderId` scope `plugin` / auto read → allow（0 ask） | `executeConnectorRead` → `localExecutor`（`apps/desktop/electron/main/tender-radar-local-tools.ts:50-56`）；保留 session principal 与 `privacy.personalContextAllowed`、联系人脱敏 |
| `radar.view.get` | `:184-192` local read | connector.invoke / 固定 connector 资源 scope `plugin` / auto read → allow（0 ask） | `localExecutor`（`:37-43`）用 Main 侧快照与 privacy 过滤；`sessionPromptGuard` 前置/读后校验保留 |
| `tender.generate_analysis` | `:63-81` high-risk | connector.invoke / connector-target external / human_required + risk high-risk → **高危二次确认** `platform.high-risk-confirm`（risk high-risk，memoryEligible:null） | 批准后 `executeConnectorAction`：前置 privacy guard → `validateProposalTarget`（analysis target/version 校验保留）→ lease → `invokeTool`（远端分析请求绑定校验保留）；`HighRiskApprovalDialog` 显示 `presentation` 文案（来源于 `approval` 声明） |
| `tender.status` | `:83-95` write | connector.invoke / connector-target external / human_required write → ask `platform.human-required`, memoryEligible session-tool | 卡片：拒绝/允许一次/本会话允许此工具（无「信任此目录」）；批准后前置 target 复核 → lease → `invokeTool`；成功仅 `action.ask`+`action.approved`（+ `connector.*`/`target.*` provenance） |
| `tender.claim` | `:97-102` write | 同上 | 同上；保留 claim 冲突/权限错误 |
| `tender.feedback` | `:104-116` write | 同上 | 同上；保留 analysis 版本/绑定校验 |
| `personal.notes.save` | `:130-145` local write | connector.invoke / connector-target scope `plugin` / human_required write → ask `platform.human-required`, memoryEligible session-tool；**无「信任此目录」** | `executeConnectorAction` → 前置 `sessionPromptGuard` → `localExecutor`（`:58-79`）；保留 principal、`privacy.personalContextAllowed`、`containsContactData` 拒绝；**审计 `scope:'plugin'`**、无 `trust-dir.added`；成功只 `action.ask`+`action.approved` |
| `personal.manual.update` | `:147-167` local write | 同上 | 前置 guard → `localExecutor`（`:95-118`）；保留 `privacy.privateModelAllowed`、字段校验/联系人拒绝 |
| `personal.followup` | `:169-182` local write | 同上 | 前置 guard → `localExecutor`（`:81-93`）；保留 privateModelAllowed/本地机会存在校验 |
| `bid.create_project` | `:194-200` write + contextHandoff | connector.invoke / connector-target external / human_required write → ask `platform.human-required`, memoryEligible session-tool | 批准后 `executeConnectorAction` 对 `contextHandoff` **跳过外层 `validateProposalTarget`**（§2.2.4/N5），仅前置 privacy guard → lease → `invokeTool` 走 `contextHandoff`（`apps/desktop/electron/main/external-service.ts:1468-1504`）调用同一 `bidImporter` 命令（保留 `resolveImportTarget` 单次校验、附件导入、`context.opened|blocked` 审计、回滚/复用项目）；结果 `{sessionId, workspacePath, projectId, ...}` 不回退 |

- 读工具 0 ask 基线：以上 8 个读工具经 `platform.connector-read` allow；不写 `action.allowed`，保留外部服务 provenance 与 `sessionPromptGuard`。**guard 语义（B14）**：所有外部工具（local 与 remote、读与写）在执行前必须先过 `sessionPromptGuard`（不存在时无操作）；local 写还需前置校验 session principal + `privacy` 开关/联系人约束；远程写再前置 `validateProposalTarget`（`contextHandoff` 按 N5 跳过）。读工具执行后再次 `sessionPromptGuard`，失败则丢弃数据返回 `CONNECTOR_DENIED`（无副作用）；**写工具执行后 guard 结果不改变已完成的写结果**：若写后 guard 失败，返回已成功结果（不返回可重试失败、不写 `action.failed`），仅记录一条 `connector.guard-post-failed` 元数据 provenance（decision `allowed`，只含 toolName/code，无正文），后续调用因前置 guard 失败被拒；测试覆盖写后隔离变化不重复写。
- 隐私隔离/主体校验保留：`registerTenderRadarExternalService`（`apps/desktop/electron/main/external-service-registration.ts:691-730`）的 `sessionPromptGuard`/`sessionIsolation`/localExecutor/remoteExecutor/`targetArgument:'targetTenderId'` 不变；`validateProposalTarget`（`apps/desktop/electron/main/external-service.ts:1293-1301`）在批准后复核 target（remote 非 handoff 写）；`teamTarget`（`:1256-1291`）校验 role 与 `privacy==='team'`；local `principal`（`tender-radar-local-tools.ts:19-21`）要求注册 session；所有原业务校验保留在 executor/执行器内。
- 会话记忆：`tender.status` 等同 target 在「本会话允许此工具」后第二次同工具同 target 0 ask；换 target 或换工具再问；`tender.generate_analysis` 高危不提供会话记忆；`personal.*` 同 target 可会话记忆，无 trust-dir，trust-dir choice 对 plugin/connector 工具由 router 拒绝 `INVALID_APPROVAL_SCOPE`。

### 3.2 bid-writing

- 本地 `read/ls/write/edit/delete/move` 保持 P0 路径：工作区/信任目录 CRUD allow、外部写一次确认（`platform.external-write`）/信任目录、高危凭据/系统目标高危二次确认；router/`workspace-executor.ts:408-490` 不变。
- `report.export` 由 §2.8.1 模型路径接管：初始 ask 由 engine 决定，保存对话框路径经 `authorizeTarget` 分类/input 拒绝/高危二次确认/CAS/预览/备份/原子写；不再有 `workspaceBoundary` 对 report.export 失效的假声明（`workspaceBoundary` 已在 P0 退役；重写 `apps/desktop/agents/bid-writing/security/approval.yaml:1-11` 注释，删除旧 `report.export` 在区内 workspace.crud/区外拒绝的失实描述，改为统一引擎/保存路径由 Main 分类/高危/备份/原子写）。
- `document.read`：改由 `PLATFORM_CONNECTOR_DESCRIPTORS` + `executeConnectorRead` 统一引擎：workspace/input/scratch、信任目录、外部普通文档读按 P0 规则 allow（外部读 0 ask），高危凭据/`<dataDir>`/系统路径触发高危二次确认，硬拒绝/别名/reparse 拒绝；不再被 P0 `authorizeDocumentReadPaths` 的 `HIGH_RISK_DENIED/SCOPE_DENIED` 过渡拒绝。
- `knowledge.search`：descriptor connector.invoke auto read allow `platform.connector-read`（0 ask），保留 `runMainKnowledgeSearch`/grounding/`tool.read` 审计；不再走 Runtime `connectorRead` envelope。
- **bid-writing RBAC 既有问题（N10）**：当前 `apps/desktop/agents/bid-writing/security/roles.yaml:5,9` 的 reviewer/admin 均 `canApprove: []`，真实 `bid-writing` profile 的 `report.export` write 审批会被 `ApprovalGate.decide`（`gate.ts:92`）以 `UNAUTHORIZED` 拒绝；P0b-2 必须同步把 reviewer/admin 的 `canApprove` 修为 `['write','high-risk']`（与 general/contract-review 其他 profile 对齐；gate 审批权限仍按风险校验），并在真实 profile 验收中验证 `report.export` 审批通过；不得以测试 harness 替代真实 profile 配置修复。
- 验收：区内 CRUD 0 ask 基线保留；`report.export` 走 engine/export executor；真实 `bid-writing` profile 的 `report.export` 审批可通过；无模型工具直接写任意路径。

### 3.3 contract-review / procurement-review

- `read`：P0 本地 router 不变；外部读 allow（不再白弹后本地拒绝）。
- `document.read` / `knowledge.search`：同 §3.2 接入统一引擎 allow/execute；合同/采购文档读取保留原 `executeDocumentRead` 解析行为与 `tool.read` provenance；P0 `document-access.test.ts` 的 `HIGH_RISK_DENIED`/`SCOPE_DENIED` 断言改写为统一引擎断言（高危 ask/approve 后可读、硬拒绝拒绝）；`document.read` 仅接受单个 `documents` 项（§2.2.2/N3/N4），`executeConnectorRead` 用 canonicalPaths 覆盖 `args.documents` 后再调 `executeDocumentRead`。
- `report.export` 模型调用：§2.8.1 engine 路径。渲染层合同导出：§2.7/§2.8.2 ContractExportService business-proposal + 共享 executor + `contractExportFence`/`verifyContractExportWorkspaceTarget` + executor 内部通过 state port 调 Gate 状态 API + 错误码映射；合同导出固定在当前会话工作区 `output/contract-review/`，路径仍只来自 Main（renderer 只传 `{sessionId,reviewId,kind,fileName}`，`apps/desktop/electron/main/contract-review/export-ipc.ts:14-28`），`export-log.json`/成功失败记录与错误码按 §2.8.2 映射保留。
- procurement-review 无本地写工具、无独立导出逻辑，复用 contract-review 的 `report.export`/document/knowledge 路径；不新增 procurement 特有豁免。

### 3.4 knowledge-qa（`knowledge.search` / `knowledge.fetch_document`）

- 两个工具都是 `knowledgeConnector` 的 `sideEffect:'read', host:'main'`（`packages/connectors/src/knowledge/index.ts:70-96`）；新增描述符（§2.2.2）走 `connector.invoke` auto read allow `platform.connector-read`（0 ask）；经 `executeConnectorRead` 复用现有 Main 知识逻辑（`runMainKnowledgeSearch`、`cacheRagFile`）。
- `knowledge.fetch_document` 的 `rag-cache` 写入：调用 `fetchAndCacheDocument` 写 `<dataDir>/rag-cache`（`ipc.ts:2563-2570`、`rag-open.ts:6-29`），是平台内部受信写：不生成 path 资源、不过 `classifyPath`、不因 `<dataDir>` 高危根触发 `platform.high-risk-confirm`、不产生 `action.ask`；**N15 路径安全**：`rag-open.ts:16` 扩展名改为白名单（`SAFE_CACHE_EXTENSIONS = {'.pdf','.doc','.docx','.xls','.xlsx','.ppt','.pptx','.txt','.md','.csv','.png','.jpg','.jpeg','.webp','.bmp','.tif','.tiff'}`，小写匹配，不在白名单则用 `''`），`datasetId`/`documentId` 段名清洗后长度上限 120，最终路径经 `path.resolve` 断言是 `cacheDir` 后代（越界抛错返回 `CONNECTOR_IO`），缓存文件名总长 ≤ 255；**legacy 扁平路径分支（`rag-open.ts:21-24`）也必须同样做扩展名白名单/段长/descendant 校验**（N21）；保留 `rag-open.ts:31-35` 段名清洗；显式 `platform.connector-read` 零审计 allow，失败写 `action.failed`（engine 失败路径）与 `tool.read.failed`（既有 `ipc.ts:2429-2430` 语义保留）。
- `knowledge.search` 保留既有 `tool.read` provenance（`ipc.ts:2774-2780`）、默认数据集持久化（`persistDefaultDataset`）、grounding/empty search 拒绝逻辑；`sessionPromptGuard` 不属于 knowledge 既有语义（不新增误拦），保持原行为。
- 无用户可写文件工具；`profile.tools` 未声明的其他工具由 §2.11 拒绝。

### 3.5 memory 与跨 profile 约束

- 见 §2.9；`memory_*` 仅在 profile `manifest.memory?.enabled !== false` 且 `rt.memory.getSettings().enabled===true` 时出现在 saddle/declared 集合（`saddle.ts:7,20`、`ipc.ts:1985,2003`），否则未声明拒绝；`memory_forget` 高危二次确认、命中 ID/digest 绑定批准、不删未预览条目；`memory_remember`/`memory_search` allow 0 ask；`memory.*` provenance 保留、无 query 正文（`apps/desktop/electron/main/memory/tools.ts:27-29,46-56`）；`memory_forget` 删除后 owner/admission 再校验保留（R8 回归语义，`memory-tools.test.ts:77-97`）；memory 审计 `scope:'plugin'`、`capability:'memory.read'|'memory.write'`（N14）；非 win32 走 `memory-action-gateway` 同策略同执行器（B7）。

### 3.6 未声明工具与通用 profile 影响

- 通用智能体（general）：本地路径/shell P0 行为不变；新增 capability `memory.*` 只影响 `memory_*` 路由；`declaredToolsOf` 在 `ipc.ts` 生产传入，补上跨 profile 越权洞；`workflow` tool step 对 general 无变化（若配置 workflow，同样走统一引擎 + workflow 子集双层校验）。
- profile 差异不写进业务 handler：任何未来外接工具只要 `ExternalToolDefinition` 声明 `sideEffect`/`local`/`resourceArgs`，自动获得 `connector.invoke` 描述符、auto-read allow 或 human_required ask、高危确认与统一审计；新增本地 agent-data 类型工具只需 `local:true` 自动得到 `plugin` scope 与会话记忆（无 trust-dir）。

## 4. 迁移顺序与切分

### 4.1 阶段划分、灰度与回滚（B9/N12）

为保证「去旧 propose 前可回滚/灰度」，新增 Main-only 临时灰度文件 `apps/desktop/electron/main/security/p0b-rollout.ts`，导出 `P0B_UNIFIED_TOOLS: ReadonlySet<string>`，由 Main 在 `buildAgentSaddle`/`buildProfileSaddle`（`apps/desktop/electron/main/saddle.ts:9-55`）注入 saddle 的 Main-only 字段 `unifiedTools?: string[]`；`SessionSaddle`（`packages/agent-host/src/types.ts:6`）增加可选 `unifiedTools?: string[]`；`resolveToolDefinitions` 对 `unifiedTools` 内的外部/连接器工具构造 `requestAction` 版 `buildPiRuntimeTools`，未列入的工具在 Phase 1–4 仍使用旧 `propose`/`connectorRead` 路径。**Phase 0–4 必须保留** `ipc.ts:889-909` 的 `bindProposalRequests`、`workflow.ts:693` 的 `onProposal`、`decideApproval` 的 legacy 执行分支（仅服务未接入 `P0B_UNIFIED_TOOLS` 的旧 propose；入口守卫拒绝已迁移工具/未声明工具，§2.5）；不能按终态提前删除，否则灰度与回滚失效（B9）。灰度期间**不**因 requestAction 失败静默回退旧 propose；回滚 = 从 `P0B_UNIFIED_TOOLS` 移除对应工具并重新构建/部署，旧通道仍在（含旧 `reportConnector` handler 与 legacy `decideApproval` 分支，保留至 Phase 5）。Phase 5 删除灰度文件、旧通道、legacy 执行分支与旧 report handler 后，回滚为 git revert 对应移除提交/回滚发布。

| 阶段 / 可拆 PR | 范围与文件 | 切换的 `P0B_UNIFIED_TOOLS` | 退出/验证 |
| --- | --- | --- | --- |
| **P0b-0 引擎与契约落地**（保持旧通道默认关闭） | `types.ts` 增 `memory.read`/`memory.write` + `CAPABILITY_KINDS`；`policy.ts` 增 connector-read/trusted-memory 规则、空资源防护与 `platformReadyFor`；`action-normalizer.ts` 增 `pathListArgs/pathListMaxItems/fixedResources/resourceScope/presentation`、`PLATFORM_CONNECTOR_DESCRIPTORS`/`PLATFORM_MEMORY_DESCRIPTORS`、`mergeToolDescriptors`、`resolveMemoryForgetTargets`、`externalToolDescriptors` 统一 connector.invoke + `resourceArgs` + presentation、`authorizeTarget`、path 剥离、资源冻结；`external-tools.ts`/`tender-radar/tools.ts` 声明 `resourceArgs`；`packages/approval/src/security/connector-contract.ts` 修订契约/错误码/结果/审计端口/事件矩阵 + `action-contract.test.ts` 更新；`packages/approval/src/gate.ts` 增 `isApprovedExecutable`/`failApprovedExecution`/`completeApprovedExecution` + `containsValue`/`AUDIT_FAILED` + `expire`/broker 按 `proposal.timeoutMs`；新增 `connector-action-executor.ts`（`executeApprovedExport`/`executeConnectorAction`/`executeConnectorRead`/`buildBusinessAction`/`requestSecondaryExportConfirmation`、state 端口注入、身份链与 CAS 校验、`verifyDocumentReadTargets` 改写 `document-access.ts`、`renderReportOutput` 拆出、`atomicWriteBytes`）；新增 `security/action-audit.ts`（共享 action.* 审计 helper）与 `security/approval-settlement.ts`（共享 `validateEngineApproval`）；`types.ts` 增 `RuntimeActionHints` + `SecurityAction.noopReason`/presentation；router 清洗 `executionHints`、execute context 增 assertOwner/assertTask/admission/proposal/canonicalProposal、validateApproval 扩展返回兼容+`proposalOfApproval` option、`declaredToolsOf` optional compat、失败 `audited` 与 `AUDIT_FAILED` 短路；`ipc.ts` execute 分派（含 context/state port/buildBusinessAction/presentation requestApproval）；`requestSecondaryExportConfirmation` 纳入 §2.7 静态白名单；`workflow.ts` runTool 路由钩子 + owner/allowedTools；`p0b-rollout.ts` + saddle `unifiedTools`；`ipc.ts` `decideApproval` 对 `business-proposal`/已迁移工具不执行、旧 legacy 分支保留；同步把 business path 调用方改成获批后调共享 executor：`requestExportReport`（strip path/返回形状/错误展示）、`ContractExportService`（`export-service.ts` 上下文/执行/状态/错误映射/`ipc.ts:6308-6344`）；旧 `reportConnector` handler 暂保留给 legacy | 空集合（`P0B_UNIFIED_TOOLS = new Set()`） | 单元/契约测试全绿：`action-contract.test.ts`、`security-policy.test.ts`、`action-normalizer.test.ts`、`connector-action-executor.test.ts`、`runtime-action-router` 新旧回归、gate 状态 API 测试；未切换工具保持旧行为；`decideApproval` business/已迁移不执行测试通过；P0/P1/P2 验收回归全绿 |
| **P0b-1 tender-radar 读写** | 顺序：先只切 8 个读工具（`tender.search,tender.get,analysis.get,news.list,sources.health,knowledge.search,personal.notes.get,radar.view.get`）验证 0 ask + `sessionPromptGuard`/principal/target 保留；再切 8 个写/高危（`tender.generate_analysis,tender.status,tender.claim,tender.feedback,personal.notes.save,personal.manual.update,personal.followup,bid.create_project`） | 先读后写，逐个工具加入 `P0B_UNIFIED_TOOLS` | `tender-radar-approval-p0b.test.ts` P0b-A4 全绿；混合灰度回归：已迁移工具旧 propose 入口被拒、未迁移工具旧 propose 仍走通；任一步可移除工具回滚 |
| **P0b-2 report/contract/procurement/bid-writing** | 启用 `report.export`（模型路径 + `requestExportReport` + ContractExportService），再启用 bid-writing/contract-review/procurement-review 的 `document.read`/`knowledge.search`；更新 `bid-writing/security/approval.yaml` 注释与 `apps/desktop/agents/bid-writing/security/roles.yaml`（reviewer/admin `canApprove: ['write','high-risk']`，N10）；Phase 2 完成后旧 `reportConnector` handler 仍留至 Phase 5 供回滚 | 加入 `report.export`；`document.read`/`knowledge.search` 按阶段 2 末或 3 初 | `approval-p0b-export.test.ts`/`approval-p0b-business-export.test.ts`、`action-normalizer.test.ts`、`contract-export-approval.test.ts`、`ipc.test.ts` 更新全绿；保存路径 input 拒绝/高危/覆盖/CAS/备份/原子写/错误映射/返回形状全覆盖 |
| **P0b-3 knowledge-qa 与文档/知识工具** | `knowledge.search`、`knowledge.fetch_document`、`document.read` 全部走 engine/connector-executor；验证 `rag-cache` allow 0 ask 与 knowledge 问答/文档解析不回归 | 加入 `document.read`、`knowledge.search`、`knowledge.fetch_document` | `knowledge-qa-approval-p0b.test.ts`、`document-read-unified.test.ts`、`document-read.test.ts`、knowledge 相关既有测试全绿 |
| **P0b-4 memory 与 workflow tool step** | `memory_*` 去特判、去 propose，Win32 走 engine + 非 win32 走 `memory-action-gateway` + `executeMemoryToolAction`；workflow tool step `runTool` 全量走 `routeAction`（含 owner 校验/workflow 子集双层） | `memory_search`/`memory_remember`/`memory_forget`（不晚于 P0b-4） | `memory-unified-approval.test.ts`（含非 win32 场景/TOCTOU/审计 scope）、`workflow-tool-step-p0b.test.ts`、`memory-tools.test.ts` 更新全绿；memory 关闭/未声明拒绝 |
| **P0b-5 去旧 propose 与清理** | 删除 `p0b-rollout.ts`、`unifiedTools` 字段与旧 `propose`/`connectorRead` 参数、`proposeFromTool`/`connectorReadFromTool`、`bindProposalRequests`/`onProposal`/memory propose 分支、Runtime `proposal`/`connectorRead` envelope 接线（保留 broker/Gate 仅给业务确认）；删除 `decideApproval` legacy 临时执行分支（§2.7），只保留 `gate.decide + broker.decide`；`reportConnector` handler 退役返回 `CONNECTOR_HANDLER_RETIRED` 并从 `connector-registry.ts` 移除注册；保留 `workflow.approval`、`requestExportReport`、`ContractExportService` 三个 broker 业务调用；确认 6 个 `approval.yaml` 仅 `requireApproval:[]` + `timeoutMs` 且 bid-writing 注释更新；删除 P0 过渡 `document-access.ts` 旧语义/旧测试（仅保留 `verifyDocumentReadTargets`） | `P0B_UNIFIED_TOOLS` 删除 | P0b-A2/A5/A6/A7/A8/A13 静态/行为断言全绿；全量 `pnpm typecheck` + `pnpm test`；任何模型路径 `opts.propose`/`connectorWriteProposal`/`connectorRead` 残留即红 |

- 顺序理由：tender-radar 是外部工具最全、隐私/目标耦合最深的 profile，先切验证 connector.invoke/resourceArgs/session-tool/高危/plugin scope；report/contract/procurement/bid-writing 依赖 §2.8 导出与共享 executor，第二阶段验证路径二次分类/CAS/业务路径去执行化/错误映射；knowledge-qa/文档读语义简单但 `rag-cache` 为内部写例外，第三阶段验证不误弹高危与路径清洗；memory 与 workflow tool step 连接收口与平台分支清理；最后才删除旧 propose/connectorRead、legacy 执行分支与旧 report handler，删除前任一阶段失败都可移除 `P0B_UNIFIED_TOOLS` 条目回滚，删除后靠 git revert 回滚对应发布提交。

### 4.2 对现有测试的改法（含完整影响面，N17/N18）

| 测试文件 | 影响原因 | P0b 改法 |
| --- | --- | --- |
| `packages/approval/test/security-policy.test.ts` | 新增 `connector.invoke` auto read / memory capability / 高危 / human_required / requireApproval / 空资源防护 | 新增用例：connector-read allow `platform.connector-read`；connector write human_required ask `platform.human-required` memoryEligible session-tool；memory_auto allow `platform.trusted-memory`（含空资源 deny 对照）；memory_forget high-risk ask；`requireApproval:['read']` 与 `['memory.write']` 方案甲可红；保留旧用例 |
| `packages/approval/test/action-contract.test.ts` | §2.2.4 修订 `connector-contract.ts` 类型/错误码/结果/审计端口/事件矩阵（R2-B1/B2/N5/N6） | 更新全部断言：新 `ConnectorExportResult` 成功含 path/backupPath/canonicalProposalId、失败含 kind/audited/canonicalProposalId?，新错误码 14 个（含 `AUDIT_FAILED`）、`ConnectorBindErrorKind` 9 个、`ConnectorExecutionStatePort`/`ConnectorExportRequest.state`/admission、`businessProvenance` 具体事件（`execution.blocked`/`connector.export.failed`/`connector.export.completed`）、`CONNECTOR_AUDIT_EVENTS` 新键位（pendingCanceled 含 `proposal.cancelled`、succeeded 为 `proposal.executed`+`connector.export.completed`） |
| `packages/approval/test/gate.test.ts`、`proposal.test.ts` | 新增 Gate `isApprovedExecutable`/`failApprovedExecution`/`completeApprovedExecution`、`containsValue` 隐私校验、`GateError('AUDIT_FAILED')`、proposal.timeoutMs 真实过期（R2-B6/N15） | 新增状态转换测试：approved→failed（CAS/隐私/哈希失效返回 undefined；`containsValue` 为真返回 undefined 且不写状态/审计；写 proposal.failed 一次、payloadSummary 仅 `{toolName,targetSystem}`、reason 截断 200）；approved→executed；审计 append 抛错时抛 `GateError('AUDIT_FAILED')` 且不改变 proposal 状态；仅 business audited 写 proposal.*；expire 读 proposal.timeoutMs（含 P2 继承）；保留旧语义 |
| `apps/desktop/test/action-normalizer.test.ts` | externalToolDescriptors 统一 connector.invoke、resourceArgs、plugin scope、presentation、platform descriptors、pathListArgs/maxItems、fixedResources 校验/冻结、authorizeTarget、report.export 剥离 path | 更新/新增断言：`tender.status` 资源 `connector-target:connector-target:T-42` scope external；`personal.notes.save` scope plugin；无 target 工具固定 connector 资源；`document.read` 单文档成功/多文档 INVALID_TARGET/缺失 INVALID_TARGET；`knowledge.*`/`memory_*` 描述符与 malformed fixedResources 拒绝；`report.export` 无 path 且带 path 被剥离、payloadHash 不含 path；`authorizeTarget` 高危/硬拒绝；资源冻结不可变 |
| `apps/desktop/test/profile-policy.test.ts` | 新 CapabilityKind、`CAPABILITY_KINDS` 白名单、`memory.write/read`、全局已知工具语义、生产 profile yaml 清理断言 | 保留旧能力/未知条目拒绝/退役字段忽略；新增 `requireApproval:['memory.read','memory.write']` 接受；全局已知工具与当前 profile 未声明区别断言；读取 6 份 `approval.yaml` 键集/空 requireApproval/bid-writing 注释 |
| `packages/agent-host/test/pi-runtime-tools.test.ts` | 非 read propose/read connectorRead 断言将失效 | 重写：`buildPiRuntimeTools` 只接收 `requestAction`；所有工具（含 `report.export`、`personal.notes.save`、`tender.generate_analysis`、`knowledge.search`、`document.read`）调用 `requestAction`（携带 executionHints 当提供）且不调用 handler/不接收 propose；`isError`/images/错误形状断言 |
| `packages/agent-host/test/connector-read.test.ts`、`pi-runtime-transport.test.ts`、`pi-sdk-runtime.test.ts`、`pi-runtime-supervisor.test.ts` | 移除 connectorRead/propose 绑定后这些断言失效或需保留 Phase 5 退役验证 | 更新为 requestAction envelope 测试；删除/改写旧 propose/connectorRead 绑定断言；Phase 5 删除的 envelope 测试不再引用（`pi-sdk-runtime.test.ts:237-238` 改为 `requestAction:`/`runtimeActionEnvelope`） |
| `packages/agent-host/test/tool-registry.test.ts`、`coding-tools.test.ts`、`workspace-tools.test.ts` | `RegistryContext` 去掉 propose/connectorRead；外部工具走 requestAction | 去掉 `propose` 夹具/改 `requestAction`；新增 `document.read`/`knowledge.search`/外部工具经 requestAction；保留本地路径/拒绝用例 |
| `apps/desktop/test/runtime-action-router.test.ts`、`approval-p0-acceptance.test.ts`、`audit-p1-acceptance.test.ts` | `declaredToolsOf`/execute context（assertOwner/assertTask/admission/proposal/presentation）/validateApproval 返回形状兼容（B13/R2-B4） | 现有断言不改（因 `declaredToolsOf` 可选兼容、execute 可选参数、validateApproval 接受旧裸 action、无 proposalOfApproval 时 context.proposal 为 undefined）；新增用例：context 包含 assertOwner/assertTask/admission/proposal/canonicalProposal/executionHints；旧 harness 3/4 参 execute 仍可用；P0/P1 验收必须保持全绿 |
| `apps/desktop/test/ipc.test.ts` | reopen `decideApproval`、`requestExportReport` 返回形状/执行路径/path 清洗、contract export、memory 分支、report.export 旧直写；P2 broker meta/owner；presentation summary/preview（R2-B4/B7） | 更新 report.export/decideApproval/requestExportReport 用例：business/已迁移不进入 legacy 执行；requestExportReport strip renderer path、force 保存框、返回 `{ok,approved,error?}` 等完整 executor（state port/kind/audited）；P2 `broker.request` meta 含 `taskId+admission` 且 task 替换拒绝；初始 summary/preview 断言（report.export `导出《title》`、tender 高危文案、memory 命中行）；旧直写断言迁共享 executor；memory 分支测试迁 engine/gateway harness；保留 owner/privacy/contract fence |
| `apps/desktop/test/contract-export-approval.test.ts`、`contract-export-ipc.test.ts` | ContractExportService 改为 `proposal/action/grant/state/admission/assertOwner/release` 上下文字段 + 获批后调共享 executor + executor 内部 Gate 状态/错误映射（N13/R2-B1） | 更新夹具注入 connectorExecutor/state port；断言 business-proposal 无 `action.*`、`verifyContractExportWorkspaceTarget` 在 bindSavePath 生效、export-log/成功/失败/取消/超时/工作区变更/错误码映射（含 `AUDIT_FAILED`→`EXPORT_FAILED`）；contract-export-ipc 成功 mock 等待完整 executor；`release` 仅在 executor 返回后 finally 调一次（成功/失败/抛错各断言一次，不早 revoke） |
| `apps/desktop/test/workflow-broker.test.ts`、`workflow-document-read.test.ts`、`workflow-knowledge.test.ts` | workflow tool step 改走 routeAction（owner.taskId/admission/workflow 子集）；broker.route 只剩业务确认 | 更新 `runTool` 调用签名/夹具；断言 workflow tool step 走 routeAction、越界 step tool/任务替换拒绝；保留 `workflow.approval` 业务确认与 `workflowRuntimeTools` 断言 |
| `apps/desktop/test/memory-tools.test.ts`、`memory-round7-regression.test.ts`、`memory-r8-regression.test.ts`、`memory-audit-regression.test.ts` | `handleMemoryToolAction` 去掉 propose；memory_forget 改 engine + hitIds/digest 绑定；memory 审计 scope plugin；非 win32 gateway（R2-B10/B11/N4/N7/N8/N18/N20） | 更新为 descriptor/policy/router/gateway harness；保留 R8 owner/admission 回归、开关关闭、agent scope 校验；新增 memory_forget 命中预览绑定（compact 截断 200 字符/最多 5 行/Gate redact）/审批等待期命中集变化 TOCTOU `MEMORY_TARGETS_CHANGED` 零删除、无命中 `noopReason` 不弹且 `requireApproval:['memory.write']` 不升级、高危两次确认、remember/search allow、scope 仅 once（session/trust-dir 拒 `INVALID_APPROVAL_SCOPE`）、scope/capability plugin、gateway resolver 必需/缺失构造期抛错/完整 decideApproval 审批链路/synthetic grant 等待 profile timeout 不误拒/失败结果映射 |
| `apps/desktop/test/memory-fence-canonical.test.ts` | `authorizeRead` alias 保留即可；TaskGrant/P0 夹具若调用 router 需兼容 | 保留 `authorizeRead` 断言；若涉及 router option 用兼容缺省或补 declaredToolsOf；不改安全断言 |
| `apps/desktop/test/document-access.test.ts`、`workspace-path-parity.test.ts` | P0 过渡 `HIGH_RISK_DENIED/SCOPE_DENIED` 将被替换；旧 `authorizeDocumentReadPaths` 改写为 `verifyDocumentReadTargets` | 更新为 `verifyDocumentReadTargets` 断言：硬拒绝仍拒、高危需 `approvedHighRisk:true`、canonical/identity/parent 复核；`workspace-path-parity` 改用新函数或 `authorizeRead` 语义并保留 input/scope 断言 |
| `apps/desktop/test/document-read.test.ts`、`packages/agent-host/test/document-vision.test.ts` | `document.read` canonical args 覆盖、单文档约束、executionHints 视觉转发；N19 多文档兼容 | 新增 `document-read.test.ts`：相对路径解析为 canonicalPath 后传入 `executeDocumentRead`、`documents` 多元素拒绝、hints `supportsImages/imageLimits` 到 render；`document-vision.test.ts` 按新 payload 路径更新；P0b-3 实施前 `rg` 检查仓库现有 `document.read` 调用/测试是否有 `documents.length>1`，有则在计划中列入同步改动或显式记录「产品改为单文档」决定（当前 `document-read.ts:505-514` 只读首项） |
| `apps/desktop/test/tender-radar-tools.test.ts`、`tender-radar-local-tools.test.ts`、`external-service.test.ts` | 工具声明加 `resourceArgs`、unified executor 集成、guard 调用次数/写后 guard 语义/contextHandoff 不重复 target 校验 | 既有 handler/隐私单测保留；新增/扩展：`bid.create_project` 单次 target 校验调用计数、写后 guard 失败不返回失败不重复写、local/remote pre-guard 断言；审批链路测试见 `tender-radar-approval-p0b.test.ts` |
| `apps/desktop/test/tool-annotations-contract.test.ts` | 工具注册 ctx 换 requestAction、描述符 capability 变化 | `definitions()` ctx 去掉 propose/connectorRead 换 requestAction；externalToolDescriptors 断言保持 `approvalClass`/annotations 方向一致；工具 annotations 列表不变 |
| `apps/desktop/test/approval-inbox.test.tsx`、`approval-present.test.ts`、`approval-trust.test.tsx` | 新 proposal 字段/无 trust-dir for connector/session-tool；parent 关联 proposal 继承 timeoutMs；N12 P2 pending 展示 | 新增/确认断言：session-tool 显示「本会话允许此工具」；connector.invoke/plugin 工具不显示「信任此目录」；高危无 session/trust；`parentProposalId`/`parentActionId` 不影响 `isPendingProposal`；高危二次确认 arm 两击；P2 pending 单独入列显示（继承 timeoutMs/preview），P1 approved 不在 pending 列表，P2 被拒/过期后只移除 P2，P1 仍 approved 且不显示假 pending |
| `apps/desktop/test/app-workflow.test.tsx`、`preload-api.test.ts`、`packages/connectors/test/report.test.ts` | `requestExportReport` 返回类型/错误展示；reportConnector handler Phase 5 退役 | 更新 preload/api mock 类型；App 错误分支断言；report 单测改用 `renderReportOutput`；Phase 5 加 handler 退役断言与 architecture scan 确认不再注册/调用 |
| `apps/desktop/test/approval-p0-acceptance.test.ts`、`audit-p1-acceptance.test.ts`、`approval-p2-acceptance.test.tsx` | P0/P1/P2 基线不应回退 | 断言不改，作为回归必须保持全绿（B13 兼容已保证）；P0b 新断言放独立 P0b 验收文件 |

### 4.3 P0b 可红验收断言（展开到测试文件，含评审新增项）

新增验收文件：`apps/desktop/test/approval-p0b-acceptance.test.ts`（真实磁盘 + router/connector-action-executor/audit/Gate harness），并配合下列新增/既有单测文件。每条必须可红。

| 编号 | 可实施断言（必须成立） | 测试文件与用例名（约定） | 删掉它会退回什么 |
| --- | --- | --- | --- |
| **P0b-A1** | `report.export` 无 `path` 参数可归一化（descriptor 无 `pathArgs`、`deferredTarget:'save-dialog'`，固定 connector 资源）；模型/调用方额外传 `path` 被剥离；engine 批准后 `bindSavePath` 弹保存框：取消不执行（`EXPORT_PATH_CANCELED`、`action.denied`、无 `report_exported`）；选普通路径可执行且 CAS 绑定 canonical path；选 `<dataDir>`/`C:/Windows`/`.env` 触发新的高危二次确认（确认前不写、拒绝/超时 `EXPORT_HIGH_RISK_DENIED`、两次点击后批准可写）；覆盖已有文件确认卡/高危卡展示旧文件大小+sha256+前20行摘要，批准后备份存在旧内容可恢复，模拟 rename/临时文件失败原文件字节不变；**保存框选 `input/` 下已存在文件 → `TARGET_DENIED`/`workspace.input-readonly` 拒绝且字节不变（B3）**；初始 `requestApproval` summary/preview 为正（`导出《title》` + 章节标题）；engine 审计序列/actionId 恒为 A0、同一事件不双写且符合 §2.3 计数表（无二次确认成功 2 行；无二次取消/CAS 失败 3 行含 1 denied；无二次技术失败 3 行含 1 failed；二次确认成功 4 行；二次拒绝 4 行含 1 denied；二次通过后 CAS/技术失败 5 行含 1 denied/failed；不写 `connector.export.failed`）；`AUDIT_FAILED` 场景：audit 端口抛错返回 `{code:'AUDIT_FAILED', kind:'audit-failed', audited:false}`、Router 不重复写、不执行副作用 | `apps/desktop/test/action-normalizer.test.ts`（report.export 无 path + path 剥离）；`apps/desktop/test/connector-action-executor.test.ts`：`report.export binds save path via CAS and writes atomically with backup`、`report.export cancels on save dialog cancel without write`、`report.export reject input scope target`、`report.export high-risk save path requires second confirm and denies before write`、`report.export overwrite preview/backup/atomic failure leaves original bytes`、`engine export audit sequences have no duplicate action events`；`apps/desktop/test/approval-p0b-acceptance.test.ts`：`P0b-A1 engine report.export end-to-end` | 退回无 path 归一化失败、保存路径直写任意目录/`input/` 覆盖、覆盖无预览/无备份/半写、错误审计/双写 |
| **P0b-A2** | 模型工具（`tender.*`、`personal.*`、`bid.create_project`、`report.export`、`memory_forget`、`memory_remember/search`、`knowledge.*`、`document.read`）全部经 `RuntimeActionRouter`/`evaluatePolicy`；`pi-runtime-tools.ts` 无 `opts.propose`/`connectorWriteProposal` 分支，options 无 `propose`/`connectorRead`；`buildPiRuntimeTools` 每个工具调用 `requestAction`（含 read）；`memory_forget` 高危二次确认，`memory_remember`/`memory_search` allow；静态架构测试断言模型工具源码无绕过 `evaluatePolicy` 的 propose 分支 | `packages/agent-host/test/pi-runtime-tools.test.ts`：`routes every external/connector/memory tool through requestAction without propose`、`maps denied/failed action results to tool error`；`apps/desktop/test/p0b-architecture.test.ts`：`model tools have no propose bypass`；`apps/desktop/test/memory-unified-approval.test.ts`：`memory_forget high-risk ask only deletes after approval`、`memory_remember/search allow through engine` | 退回 `pi-runtime-tools.ts:157` 两套审批并存、`requireApproval`/高危/记忆规则失效 |
| **P0b-A3** | `requireApproval` 方案甲可红：临时 profile `requireApproval:['read']` 时工作区内 `read` 为 ask（`profile.require-approval`、`memoryEligible:null`），删除后 allow；`requireApproval:['memory.read','memory.write']` 可规范化并升级 memory allow；`externalToolDescriptors` 非 read 仍 `approval_class:'human_required'` ask；生产 6 份 `approval.yaml` 键集仅 `requireApproval`/`timeoutMs`、全 `[]`、bid-writing 注释无旧口径；`normalizeProfilePolicy` 拒绝未知条目/非法 timeout、忽略退役字段、接受全局已知工具名 | `packages/approval/test/security-policy.test.ts`：`requireApproval is a tightening on top of allow`、`memory capability requireApproval works`；`apps/desktop/test/profile-policy.test.ts`：`profile-policy derives CAPABILITY_KINDS including memory`、`production approval yaml only contains requireApproval and timeoutMs` | 退回 `requireApproval` 死配置/新 memory capability 被拒/重复条目回潮/退役字段复活 |
| **P0b-A4** | tender-radar 迁移：读工具 0 ask 且 `sessionPromptGuard`/主体校验/`validateProposalTarget`/local principal 隐私隔离仍生效；`tender.generate_analysis` 高危二次确认（risk high-risk、无本会话/信任按钮、两击才批准、requestApproval summary `生成团队详评`/preview 含 `预计成本 ¥2 · 约 1–3 分钟 · 缓存优先`）；`tender.status` 等普通外部写 ask 一次提供「本会话允许此工具」（无「信任此目录」），选本会话后同工具同 target 第二次 0 ask，换 target 再 ask；`personal.*` 本地写走 connector.invoke/plugin scope，审计 `scope:'plugin'` 且 **无** `trust-dir.added`/无「信任此目录」，选 trust-dir 被拒 `INVALID_APPROVAL_SCOPE`；`bid.create_project` 与 tender 写前置 `sessionPromptGuard` 覆盖 local/remote；`bid.create_project` contextHandoff 行为/结果不回退且只做一次 target 校验（与 `invokeTool` 内 `resolveImportTarget` 对齐，外层不重复）；`knowledge.fetch_document` `rag-cache` allow 0 ask 无高危；`document.read`/`knowledge.search` 同套 allow 与高危/硬拒绝规则；写后 guard 失败不改写成功/不重复写 | 新增 `apps/desktop/test/tender-radar-approval-p0b.test.ts`：`tender reads stay 0 ask with privacy guard and target checks`、`tender generate_analysis requires high-risk double confirmation with presentation`、`tender status asks once and supports session allow per target without trust dir`、`personal writes use plugin scope with audit and no trust dir`、`bid create project keeps contextHandoff with single target check`、`post-write guard change does not fail or duplicate write`；新增 `apps/desktop/test/knowledge-qa-approval-p0b.test.ts`：`knowledge fetch document rag-cache write stays allow without high-risk ask`；`apps/desktop/test/document-read-unified.test.ts`：`document read allows trusted/external and requires high-risk confirm for protected targets`；`approval-p0b-acceptance.test.ts`：`P0b-A4` | 退回外部写绕过引擎、隐私保护削弱、`personal.*` 误弹目录信任、knowledge 误弹高危、document.read 过渡误拒/误放、重复 target 复核或写后误报失败诱发重复写 |
| **P0b-A5** | workflow tool step（`workflow.ts:417-530`）走统一引擎：`runTool` 对 read/写/外部都构造 `RuntimeActionRequest` 调用 `routeAction`/actionRouter，不再直接 handler 或 `broker.route(connectorWriteProposal)`；routeAction 校验 owner.taskId+admission 与 workflow 子集；静态断言按 §2.7 拆分：① `broker.route(` 仅允许 3 处业务确认；② `rt.gate.submit(` 仅允许 `workflow.ts` 的 `createBroker.request` 内；③ `broker.request(` 外部调用白名单固定为 `ipc.ts` actionRouter `requestApproval` + `connector-action-executor.ts` 导出的共享 `requestSecondaryExportConfirmation` helper（被两个 bindSavePath 共用）+ `workflow.ts` createBroker 内部/业务 route + 测试 mock；`mainBindSavePath`/`requestExportBindSavePath` 不得绕过 helper 直接调 `broker.request`；测试用 AST/文件+函数/导出名定位且验证删掉实现会红 | 新增 `apps/desktop/test/workflow-tool-step-p0b.test.ts`：`workflow tool steps route through unified action router for read and write`、`workflow task replacement and unlisted step tools are denied`；`apps/desktop/test/p0b-architecture.test.ts`：`broker.route call sites are exactly the three business confirmations`、`gate.submit only appears in broker request`、`broker.request allows engine requestApproval and business route`；更新 `workflow-broker.test.ts`/`workflow-document-read.test.ts`/`workflow-knowledge.test.ts` | 退回 `workflow.ts:516-529` 第二条策略旁路、半模型写绕过 `evaluatePolicy`、或静态测试误杀合法 engine ask/无法落地 |
| **P0b-A6** | Phase 5 终态：`decideApproval` 只做 `gate.decide` + `broker.decide`（+ 返回 canonical proposal / owner 失败处理），不再弹保存框、`updateApprovedPayload`、`CapabilityGateway.issue/execute`/`rt.executor.execute`、合同 fence 执行；lease/执行只在执行器/路由获批后发生；`connector-action-executor` 复核 target/payloadHash/CAS/身份链；`workflow.approval` 业务确认仍能经 decideApproval 完成；Phase 0–4 legacy 执行分支仅限未迁移旧 propose，business-proposal 与 `P0B_UNIFIED_TOOLS` 工具必须被跳过（单测锁定） | `apps/desktop/test/approval-p0b-acceptance.test.ts`：`P0b-A6 decideApproval never issues lease or executes`；`apps/desktop/test/ipc.test.ts` 更新；`apps/desktop/test/workflow-broker.test.ts` workflow.approval 回归；`p0b-architecture.test.ts` 终态无 legacy 分支 | 退回 `ipc.ts:5420-5628` 直接发 lease/执行旧路径；或灰度期旧分支误执行已迁移/业务 proposal |
| **P0b-A7** | 渲染层 `requestExportReport` 保留 broker/Gate 业务确认（`auditMode:'business-proposal'`），且 **handler 删除 renderer `summary.path`、bindSavePath 忽略任何 payload.path 强制弹保存框**（传 `{path:'<任意>'}` 仍弹框；取消不写文件返回 `EXPORT_PATH_CANCELED`，无 `report_exported`）；批准后显式调共享 `connectorActionExecutor.executeApprovedExport`（传 `state` port/`buildBusinessAction(proposal,grant)`/`assertOwner`/`admission`）完成分类/高危二次确认/覆盖预览/备份/原子写/CAS/lease/执行并写文件；**executor 内部**完成 `completeExecution`/`failExecution`/`businessProvenance('connector.export.completed'|...)`，返回 `{ok:true,path,backupPath?,canonicalProposalId}`；handler 只追加 `report_exported` 返回 `{ok:true,approved:true}`；`decideApproval` 全程未执行；初始 `proposal.created/approved` 保留且 `payload_summary` 仅 `{toolName,target}` 元数据；二次确认新建 `parentProposalId` 关联 Gate proposal 继承 `timeoutMs`/preview/risk 并走 HighRisk/ApprovalCard；P2 pending 展示、P1 approved 不显示待定、P2 拒绝只移除 P2；`broker.request` meta 含 `taskId+admission`，task 替换取消审批不执行；`buildBusinessAction` 带 `externalEffect:'connector'`，lease 真签发/消费；返回类型/preload/App 错误展示同步 | `apps/desktop/test/approval-p0b-business-export.test.ts`：`requestExportReport waits for full executor and returns ok only after disk write`、`requestExportReport ignores renderer path and forces save dialog`、`requestExportReport cancellation/high-risk/overwrite cancel returns ok:false approved:false`、`requestExportReport appends report_exported only on success`、`requestExportReport P2 task/admission replacement cancels and does not execute`、`requestExportReport lease is issued/consumed with externalEffect`；`apps/desktop/test/ipc.test.ts`/`app-workflow.test.tsx`/`preload-api.test.ts` 更新 | 退回 `requestExportReport` 依赖 `decideApproval` 执行、renderer `summary.path` 跳过保存框直写、`approved:true` 但未落盘、两套边界判定 |
| **P0b-A8** | 业务路径 `auditMode:'business-proposal'`：① 保存框取消/覆盖取消/高危拒绝/owner 撤销（已批准 P1 或无二次确认）→ **executor** 调 `state.failExecution` → Gate `proposal.failed`（合法 approved→failed）+ `execution.blocked`；② 备份/原子写/目标变化/CAS/IO 技术失败 → executor failExecution → Gate `proposal.failed` + `connector.export.failed`；③ 二次确认 P2 仍 pending 被拒/超时/取消 → Gate `P2 proposal.denied`/`proposal.expired`/`proposal.cancelled`，P1 保持 approved，仅补 `execution.blocked`（不调 failExecution）；④ 初始 P1 pending 被拒/超时/取消 → Gate `proposal.denied/expired/cancelled`，handler 仅补 `execution.blocked`（不重复 proposal 事件）；⑤ `AUDIT_FAILED`（Gate audit 抛错）→ 返回 `AUDIT_FAILED`，proposal 状态不改/不重复审计；所有场景 **不出现任何 `action.*`**，写 `rt.errors` error-store，`requestExportReport` 返回 `{ok:false,approved:false,error}` 且不写 `report_exported`；成功由 executor `completeExecution` 写 `proposal.executed` + `connector.export.completed`；返回结果均含 `kind/audited/canonicalProposalId?`；Gate `containsValue`/隐私失效时 fail/complete 返回 undefined 不写状态/审计；engine 路径对应场景改写唯一一条 `action.denied`/`action.failed` 且不写 `connector.export.failed`；Gate 真实状态断言（非仅审计行） | `apps/desktop/test/approval-p0b-business-export.test.ts`：`business-proposal export audit matrix has zero action.* rows`、`business proposal state transitions stay legal and non-duplicated`、`engine-action export audit matrix uses action.denied/failed once`、`business export result carries kind audited canonicalProposalId`、`gate complete/fail rejects privacy containsValue and audit failure`；`apps/desktop/test/connector-action-executor.test.ts` 对应事件断言；`packages/approval/test/gate.test.ts` `failApprovedExecution/completeApprovedExecution` | 退回业务路径误写 `action.*`、approved 状态被非法改 denied/expired、取消/失败无状态或重复事件、`approved:true` 但未写出文件 |
| **P0b-A9** | 未声明工具拒绝：`contract-review` 请求 `write`/`tender.status`、`knowledge-qa` 请求 `report.export`、memory 关闭/未启用时请求 `memory_forget` → `status:'denied'`、`ruleId:'profile.tool-not-declared'`、`error.code:'TOOL_NOT_DECLARED'`，不触发执行/文件写/外部调用，写 1 条 `action.denied` 元数据；声明内工具正常；`declaredToolsOf` 缺省兼容模式仍不拦截旧 harness（单测）；生产 `ipc.ts` 传入 `declaredToolsOf` 且返回空集合时全部拒绝；workflow 子集越界返回 `WORKFLOW_TOOL_NOT_ALLOWED` | 新增 `apps/desktop/test/profile-declared-tools.test.ts`：`undeclared tools are denied before normalization and execution`、`declaredToolsOf omitted keeps legacy compat and empty set fails closed`、`production router passes declaredToolsOf`；`p0b-architecture.test.ts`；`packages/agent-host/test/tool-registry.test.ts` 未知工具仍抛错 | 退回仅 `handleConnectorRead` 检查外部读、requestAction 伪造跨 profile 工具可越权，或新 option 必填打断 P0/P1 harness |
| **P0b-A10** | 文档/知识读统一：`document.read` 工作区/input/scratch/信任目录/外部普通路径 allow，`.env`/`<dataDir>`/`C:/Windows`/`~/.ssh` 高危二次确认（批准前不返回内容，批准后身份/parent/reparse/hardlink 复核通过才读），硬链接别名/`.sparkii`/根硬拒绝；多 `documents` 元素被 `INVALID_TARGET` 拒绝，单文档相对路径解析为 canonicalPath 并覆盖 `args.documents` 后传给 `executeDocumentRead`；`executionHints.supportsImages/imageLimits` 从 RuntimeActionRequest 经 Router 清洗转发到执行器（视觉 PDF 用例断言）；`knowledge.search`/`knowledge.fetch_document` 0 ask 且保留 `tool.read`/grounding/rag-cache 路径清洗（扩展名白名单/段长/descendant 断言）；P0 过渡 `HIGH_RISK_DENIED/SCOPE_DENIED` 不再作为统一引擎结果 | `apps/desktop/test/document-read-unified.test.ts`：`document.read high-risk requires approval and revalidates identity`、`document.read rejects multi-document and passes canonical documents`、`document.read receives sanitized executionHints`、`document.read hard denies aliases and .sparkii`；`apps/desktop/test/document-read.test.ts`；`apps/desktop/test/knowledge-qa-approval-p0b.test.ts`：`rag-cache path guard rejects traversal/unsafe extension`；`apps/desktop/test/document-access.test.ts` 改写 | 退回 P0 过渡拒绝高危/信任文档、多文档只读首项却全量授权、executionHints 丢失导致扫描 PDF 退化、rag-cache 越界 |
| **P0b-A11** | 记忆统一：`memory_remember`/`memory_search` 经 router/gateway allow `platform.trusted-memory`（0 ask、无 action.allowed、保留 memory.* provenance 无 query 正文）；`memory_forget` 高危二次确认（两击、无本会话/信任按钮），descriptor payload 绑定排序 hitIds+hitDigest，预览展示命中行；**等待批准期间新增/替换同名记忆导致命中集/文本变化 → 批准后返回 `MEMORY_TARGETS_CHANGED`（failure 经 Router/gateway 写唯一 `action.failed`）、零删除（B6）**；拒绝/超时/owner 变化不删；无命中 `noopReason` allow 不弹审批（即使 `requireApproval:['memory.write']`，N4）返回未找到；批准后只删审批集合且保留 R8 owner/admission 校验；`memory_forget` 预览截断 200 字符/最多 5 行且经 Gate redact（N20）；memory 审计行 `scope:'plugin'`、`capability:'memory.read'|'memory.write'`；**非 win32/无 security 通过 `memory-action-gateway` 得到与 win32 相同行为：注入 resolver、仅 once scope（session/trust-dir 拒 `INVALID_APPROVAL_SCOPE`）、broker meta 仅 `{sessionId,profileId}`+ownerAssert、完整 decideApproval 审批链路、synthetic grant 等待 profile timeout 不误拒、共用 action-audit helper；拒绝未声明/关闭（B7/R2-B10/B11）** | `apps/desktop/test/memory-unified-approval.test.ts`：`memory tools route through action router and keep provenance redaction`、`memory_forget binds hit ids and rejects changed target set`、`memory_forget requires high-risk confirmation and respects owner revocation`、`memory_forget empty hits skip requireApproval and approval`、`memory preview lines truncated and redacted`、`memory tools work without win32 security via memory gateway`、`memory gateway resolves hit ids and enforces once scope`、`memory gateway completes high-risk forget approval through decideApproval`、`memory audit uses plugin scope and memory capabilities`；`memory-tools.test.ts`/`memory-r8-regression.test.ts` 更新 | 退回 `ipc.ts:818-833` 特判与 propose 绕过、批准后重查 TOCTOU 删除未预览条目、memory 删除不在统一高危/审计内、非 win32 记忆全部 `platform.security-unavailable` |
| **P0b-A12** | 授权/CAS/身份链/目标复核/错误码：`ExecutionAuthorization` 缺 `approvedHighRisk:true` 对高危路径返回 `HIGH_RISK_UNAPPROVED`；`actionId`/`approvedPayloadHash` 不匹配、篡改 payload → `AUTHORIZATION_INVALID`/`PAYLOAD_CHANGED`；`updateApprovedPayload` stale/replaced/privacy-redacted → `APPROVAL_INVALIDATED`；保存框后目标被替换/父链变化/reparse/硬链接 → `TARGET_DENIED`/`TARGET_CHANGED` 不写；engine 二次确认 P2 `parentActionId/parentProposalId` 双绑不匹配或 stale P1 被拒；business P1/P2 身份链/authorization 校验失败 fail closed；新错误码（含 `AUDIT_FAILED`）全部在 `ConnectorExportErrorCode` 且 `action-contract.test.ts` 覆盖；`ConnectorExportResult` 失败分支带 `kind/audited/canonicalProposalId?`；Gate `isApprovedExecutable`/privacy/`containsValue` 拦截与 `AUDIT_FAILED` 映射；合同导出错误码→`ContractExportResult` 映射断言 | `apps/desktop/test/connector-action-executor.test.ts`：`rejects stale CAS and target changes before write`、`rejects high-risk without main authorization`、`rejects mismatched parent action/proposal chain`；`apps/desktop/test/approval-p0b-acceptance.test.ts`：`P0b-A12`；`apps/desktop/test/contract-export-approval.test.ts` 错误映射 | 退回可伪造 auth/绕过 CAS 换路径/二次确认身份链断裂/错误码未定义无法返回 |
| **P0b-A13** | 灰度/退役终态：Phase 5 后 `p0b-rollout.ts` 与 `unifiedTools` 字段删除，`buildPiRuntimeTools`/`tool-registry`/`pi-sdk-runtime` 无 `propose`/`connectorRead` 参数或调用，`ipc.ts` 无 `bindProposalRequests`/memory propose 分支，`workflow.ts` 无 `onProposal`/`broker.route(connectorWriteProposal)`，旧 `reportConnector` handler 退役且不在 `connector-registry.ts` 注册；**静态扫描范围精确限定（N22）**：`packages/agent-host/src/{pi-runtime-tools,pi-sdk-runtime,tool-registry}.ts` 与 `apps/desktop/electron/main/{ipc,workflow}.ts` 的模型/工作流路径；允许 `ipc.ts` 的 `requestExportReport`、`apps/desktop/electron/main/contract-review/export-service.ts` 的 `connectorWriteProposal('report.export', ...)` 业务调用、`workflow.ts` `requestApproval`/`broker.route` 与 `packages/agent-host/src/write-tool-presentation.ts` 的类型/辅助；排除测试文件与上述业务白名单，避免 `rg` 误伤（N22）；测试按文件+函数白名单断言可红；Phase 1–4 期间混合灰度回归：已迁移工具旧 propose 被拒、未迁移工具旧 propose 走通、无静默回退 | `apps/desktop/test/p0b-architecture.test.ts`：`legacy propose and connectorRead tool routing are removed`、`legacy proposal envelope rejects migrated tools and allows only unmigrated legacy tools`、`reportConnector retired handler is not registered`；`apps/desktop/test/approval-p0b-acceptance.test.ts` 灰度混合集合用例 | 退回灰度开关变永久死配置、旧通道时序矛盾（提前删除导致灰度不可用或未迁移工具失效）、残留第二条模型提案通道或静态扫描误伤业务确认 |

### 4.4 验收执行命令

- 单文件/阶段：`pnpm vitest run packages/approval/test/security-policy.test.ts packages/approval/test/action-contract.test.ts packages/approval/test/gate.test.ts apps/desktop/test/action-normalizer.test.ts apps/desktop/test/connector-action-executor.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts apps/desktop/test/tender-radar-approval-p0b.test.ts apps/desktop/test/knowledge-qa-approval-p0b.test.ts apps/desktop/test/document-read-unified.test.ts apps/desktop/test/memory-unified-approval.test.ts apps/desktop/test/workflow-tool-step-p0b.test.ts apps/desktop/test/profile-declared-tools.test.ts apps/desktop/test/p0b-architecture.test.ts`
- 全量：`pnpm typecheck` 与 `pnpm test`（保留 P0/P1/P2 既有验收 `approval-p0-acceptance.test.ts`、`audit-p1-acceptance.test.ts`、`approval-p2-acceptance.test.tsx` 全绿）。

## 5. 失败模式、审计归属与安全边界

### 5.1 失败模式与错误处理

| 场景 | 行为 | 错误码 / 审计 / UX |
| --- | --- | --- |
| profile 未声明工具 | 不 normalize/不执行；`action.denied` 元数据（rule `profile.tool-not-declared`）；workflow 子集越界 rule `workflow.tool-not-allowed` | `TOOL_NOT_DECLARED` / `WORKFLOW_TOOL_NOT_ALLOWED`；工具返回结构化错误；无外部/文件副作用 |
| 归一化失败（缺 target/pathList、document 多元素、非法 fixedResources、unknown） | 不执行；`action.denied` | `ACTION_NORMALIZATION_FAILED` / `INVALID_TARGET` / `UNKNOWN_TOOL`；模型见 error |
| 策略 deny（硬拒绝/plan/未授权/input 写等） | 不执行；`action.denied` | 既有 ruleId（`platform.critical-target`/`platform.trust-anchor`/`platform.capability-not-granted`/`workspace.input-readonly` 等）；`POLICY_DENIED` |
| 高危 ask 被拒绝/超时/审计失败 | 不执行；拒绝写 `action.denied`；审计失败不弹窗返回 `AUDIT_FAILED`（沿用 `runtime-action-router.ts:394-405` fail closed）；不授予会话记忆/信任目录 | `USER_DENIED`/`EXPIRED`/`AUDIT_FAILED`；UI 移除 pending 并提示 |
| connector 读/写执行失败（工具 `{ok:false}`、外部服务错误、privacy/target 失败、knowledge IO） | 读：前置+后置 guard 失败均拒绝返回（无副作用）；写：前置 guard/target 失败不执行（无副作用）；执行失败 `connector-action-executor` 写唯一一条 `action.failed`（audited:true）并返回 failure；保留 `connector.*`/`tool.*` provenance；不静默回退旧 propose | 原错误码（`CONNECTOR_DENIED`/`PRIVACY_DENIED`/`PRINCIPAL_DENIED`/`TARGET_DENIED`/`SESSION_ISOLATED`/`CONNECTOR_IO`/`LOCAL_TOOL_FAILED`）；工具 isError |
| 写后 guard 失败（B14） | 已完成的写保持成功结果，不改判失败、不写 `action.failed`、不诱发重试；写一条 `connector.guard-post-failed` 元数据 provenance；后续调用前置 guard 拒绝 | 原成功结果返回；日志/provenance 记录 code；测试覆盖不重复写 |
| `report.export` 保存框取消 / 硬拒绝 / input 目标 / 高危拒绝 / 覆盖取消（engine） | 不写文件、不写 `report_exported`；`bindSavePath` 经 `audit.engineAction` 写唯一一条 `action.denied`（ruleId `report.export.path-canceled` / `report.export.target-denied` / `workspace.input-readonly` / `platform.high-risk-confirm` / `report.export.overwrite-confirm`），`audited:true` 防 Router 重复 | `EXPORT_PATH_CANCELED` / `TARGET_DENIED` / `EXPORT_HIGH_RISK_DENIED` / `EXPORT_OVERWRITE_CANCELLED` |
| `report.export` 备份/原子写/目标变化/授权/IO 失败（engine） | 不替换原文件；临时文件清理；目标字节不变；`connector-action-executor` 写唯一一条 `action.failed`（不写 `connector.export.failed`），`audited:true` | `BACKUP_FAILED` / `ATOMIC_WRITE_FAILED` / `IO_FAILED` / `TARGET_CHANGED` / `TARGET_DENIED` / `AUTHORIZATION_INVALID` / `PAYLOAD_CHANGED` / `HIGH_RISK_UNAPPROVED` |
| CAS 绑定失败（`updateApprovedPayload` 返回 undefined / stale / privacyRedacted / containsValue / hash 失效） | 不执行、不写文件；engine `bindSavePath` 写一条 `action.denied`（`approval.invalidated`）；business：`kind:'validation-failed'` → executor 调 `state.failExecution(P_exec,'approval.invalidated')` 写 `proposal.failed` + `execution.blocked`（不写 `connector.export.failed`）；`state.failExecution` 返回 `undefined` 则 fail closed 不追加状态/审计 | `APPROVAL_INVALIDATED`；写 error-store；不写 `report_exported` |
| `ExecutionAuthorization` 不匹配 / 缺高危批准 / 二次确认父链不匹配 | 执行器拒绝，不落盘；engine 写一条 `action.failed`（或 denied 按错误类型）；business Gate fail + `connector.export.failed` | `AUTHORIZATION_INVALID` / `PAYLOAD_CHANGED` / `HIGH_RISK_UNAPPROVED` / `APPROVAL_INVALIDATED`；不重试绕过 |
| `report.export` business-proposal 保存框等待期 owner/task 撤销/隐私变更（N10/R2-B4） | 不发 lease/不写；`bindSavePath` 返回 `kind:'task-revoked'`（P_exec 仍 approved）→ **executor** 调 `state.failExecution(P_exec,'task-revoked')` 写 `proposal.failed`、写 `execution.blocked` 一次，handler 写 error-store；若二次确认 P2 pending 期间撤销由 Gate cancelTask/cancelSession 取消（`proposal.cancelled/denied`），P1 保持 approved，executor 返回 `kind:'pending-cancelled'|'task-revoked'` 并补一次 `execution.blocked`；无 `action.*` | `TASK_REVOKED`（按 §2.8.2 映射合同为 `EXPORT_FAILED`）；renderer 展示 error.message；不写 `report_exported` |
| `report.export` business-proposal 取消/拒绝/技术失败（B4/B5/R2-B1） | 状态转换统一由 **executor** 通过 `request.state` 执行（handler/ContractExportService 不调 Gate API），结果返回 `{ok:false,error,kind,audited:false,canonicalProposalId?}`：初始 P1 pending 被拒/超时/取消由 Gate 写 `proposal.denied/expired/cancelled`，handler 只补 `execution.blocked` + error-store 并返回 `EXPORT_DENIED`/`EXPORT_APPROVAL_EXPIRED`（不重复 proposal 事件）；P1 已批准且无二次确认的取消/硬拒绝/高危拒绝/覆盖取消/owner 撤销 → executor `state.failExecution(P_exec)` 写 `proposal.failed` + `execution.blocked`；P2 pending 被拒/超时/取消 Gate 写 `P2 proposal.denied/expired/cancelled`，P1 保持 approved，executor 只补 `execution.blocked`（不调 failExecution）；备份/原子写/目标变化/授权/IO 技术失败（`kind:'technical-failure'`）→ executor `state.failExecution(P_exec)` 写 `proposal.failed` + `connector.export.failed`；全程无 `action.*`、无重复 proposal 事件；写 error-store；不写 `report_exported` | `EXPORT_PATH_CANCELED`/`EXPORT_HIGH_RISK_DENIED`/`EXPORT_OVERWRITE_CANCELLED`/`TARGET_DENIED`/`BACKUP_FAILED`/`ATOMIC_WRITE_FAILED`/`APPROVAL_INVALIDATED`/`IO_FAILED`/`TASK_REVOKED`/`AUDIT_FAILED`；renderer 展示 `error.message` |
| 外部工具 target/privacy 复核失败（`tender.*`/personal 写后台变更、privacy 撤销、role 失效） | 前置校验失败不调用外部写/不写本地 agent-data；执行中远端拒绝返回 failure；engine 写 `action.failed`（audited） + `execution.blocked` provenance；返回 `{ok:false,error}` | `PRIVACY_DENIED`/`PRINCIPAL_DENIED`/`TARGET_DENIED`/`SESSION_ISOLATED`/`CONTEXT_OPEN_UNAVAILABLE`（bidImporter 失败原码） |
| `bid.create_project` contextHandoff 失败 | 不创建/复用半成品（命令内部回滚与 `context.blocked` 审计）；外层不重复 target 校验；不退回旧 propose 建第二会话 | `CONTEXT_OPEN_UNAVAILABLE`/`CONTEXT_BLOCKED`/导入原错误码 |
| `knowledge.fetch_document` 缓存写失败/路径非法 | 扩展名白名单/段长/descendant 校验失败或 IO 失败 → 不返回伪造路径；engine 写 `action.failed`；保留 `tool.read.failed` | `CONNECTOR_IO`/`PLATFORM_BACKEND_UNSUPPORTED`；错误可重试 |
| 审计写入失败（ask/approved/failed 关键路径与 Gate `proposal.failed/executed`） | fail closed：`action.ask` 写失败不弹窗 `AUDIT_FAILED`；批准写失败不执行并回滚 trust-dir；拒绝类写失败仅日志；`audit.engineAction` 抛错 → `ConnectorExportResult {ok:false,error:{code:'AUDIT_FAILED'},kind:'audit-failed',audited:false}`，Router 见到 `AUDIT_FAILED` 直接返回失败不再重写；business Gate `failApprovedExecution/completeApprovedExecution` 写审计抛 `GateError('AUDIT_FAILED')` 且不改变 proposal map，executor 映射为 `AUDIT_FAILED`（若文件已写则保留已写文件、写 error-store、不追加 `report_exported`、不重复写） | `AUDIT_FAILED`；写 error-store；写前失败无副作用，写后失败不重试重复写 |
| 灰度开关工具运行异常 / 混合集合 | 已迁移工具绝不自动回退旧 propose（返回失败/错误并记日志/error-store）；旧 proposal envelope 若工具在 `P0B_UNIFIED_TOOLS` 直接拒绝 `TOOL_ROUTE_MIGRATED`；未迁移工具旧 propose 仍可走 legacy 且不绕过策略；回滚 `P0B_UNIFIED_TOOLS` 或 revert | 对应工具错误码；不影响已迁移其他工具 |

### 5.2 审计归属（与主 spec §4.1/P1-A2 一致，B4/B5/N14/N20）

| 事件 | 归属/写入者（唯一） | engine-action（模型工具） | business-proposal（requestExportReport/ContractExportService/业务 workflow） |
| --- | --- | --- | --- |
| `action.ask` / `action.approved` / `action.denied` / `action.allowed` / `action.failed` | Router 的 Main 审计适配器（`runtime-action-router.ts` / `ConnectorExportAudit.engineAction`）；executor/bindSavePath 只调用端口；`audited` 防重 | 初次 `action.ask`+`action.approved`；二次确认同 actionId=A0 追加 `action.ask`+`action.approved`（或 `action.denied`）；取消/硬拒绝/CAS 失效追加唯一一条 `action.denied`；备份/原子写/目标变化/授权失败追加唯一一条 `action.failed`；成功不写 `action.approved`（重复）/`action.executed`；`platform.connector-read`/`platform.trusted-memory` 不写 `action.allowed`；memory 审计 scope=`plugin`、capability=`memory.read`/`memory.write` | **绝不写**（`CONNECTOR_AUDIT_EVENTS['business-proposal'].actionEvents = []`） |
| `proposal.created/approved/denied/expired/cancelled` | `ApprovalGate`（`gate.ts:63-69,82-88,100-102,132-144,189-208`，仅 `isBusinessAuditedProposal`；`decide/expire/cancelMatching` 仍只处理 pending） | 不写（`auditMode:'engine-action'` → `isBusinessAuditedProposal` false；`caller` 工具动作也不写） | 保留，`payload_summary` 仅 `{toolName,targetSystem}` 元数据；P1/P2 初始审批正常写；pending P2 denied/expired/cancelled 由 Gate 写；不重复 |
| `proposal.executed` / `proposal.failed` | P0b 业务路径状态/审计仅由 `ApprovalGate` 的 `isApprovedExecutable`/`completeApprovedExecution`/`failApprovedExecution` 写（仅 `isBusinessAuditedProposal`；CAS 含 `!privacyRedacted && !containsValue`；审计失败抛 `GateError('AUDIT_FAILED')` 且不改状态）；**仅 executor 调用 `request.state`**，handler/`ContractExportService` 不调用；Phase 1–4 未迁移 legacy proposal 仍可由旧 `ConnectorExecutor` 写至 Phase 5 | 不写 | `P_exec` 成功 `proposal.executed`；已批准后取消/硬拒绝/owner 撤销/备份/原子写/CAS/IO 失败 `proposal.failed`；P1 作为父级在 P2 存在时保持 approved（不改 denied/expired）；pending P2 被拒/过期/取消由 Gate `decide/expire/cancelMatching` 写 `proposal.denied/expired/cancelled` |
| `execution.blocked` / `connector.export.failed` / `connector.export.completed` | `connector-action-executor` 经 `audit.businessProvenance`（仅具体 provenance，无 Gate 状态；gateway/proposal.* 由 Gate 写） | `connector.export.failed` 不写；`execution.blocked` 仅安全拒绝/前置校验失败 provenance（metadata）；失败主事件 `action.failed`/`action.denied` 经共享 `action-audit.ts` | 用户取消/拒绝/超时/owner 撤销/P2 pending 失败、前置校验/target 失败写 `execution.blocked` 一次；备份/原子写/目标变化/授权/IO 技术失败写 `connector.export.failed` 一次；成功写 `connector.export.completed` provenance；不写 `action.*`、不写 `proposal.*` |
| `gateway.lease-issued` / `gateway.execution-blocked` | `connector-action-executor`/Router 执行 provenance（`ipc.ts:5542-5556,5584-5598` 逻辑迁入 executor） | 保留元数据（actionId/fingerprint/payloadHash，无正文）；不计入决策事件上限 | 同样保留 provenance |
| `tool.read` / `tool.read.denied` / `tool.read.failed` | `connector-action-executor.executeConnectorRead`（knowledge/document/ontology 路径） | 保留元数据（`documentReadAuditSummary`/`searchAuditSummary`/ontology 脱敏，`ipc.ts:2681-2687,2774-2780`）；不写 query/正文/ontology 原文 | 同 engine 读路径（不冒充模型决策） |
| `connector.*` / `connector.request*` / `connector.tool.*` / `connector.target.*` / `connector.local-action.*` / `connector.guard-post-failed` / `connector.export.completed` | `external-service.ts`/executor provenance | 保留（tool/target/action/requestId/结果规模/code，无正文）；不重复计入 decision 行 | 保留；合同导出/报告导出成功显式写 `connector.export.completed`（不再用模糊 `connector.*` 占位） |
| `memory.remember` / `memory.search` / `memory.forget` | `executeMemoryToolAction` provenance（`apps/desktop/electron/main/memory/tools.ts`） | 保留（scope/id、length+sha256、removed 数，无 query 正文）；`memory_forget` 决策由 engine 写 `action.*`（`actionId` 等），provenance 不重复计入 ≤2；审计 scope `plugin`、capability memory.* | 无（memory 不属业务 proposal） |
| `trust-dir.added`/`trust-dir.removed`/`approval.session-granted` | Router/trusted-dir store（`trusted-dirs.ts:180-210`、`runtime-action-router.ts:224-236`） | 仅路径外部写/会话记忆授予时发生；connector/plugin/personal 不产生 `trust-dir.added`；高危永不进入记忆/信任；memory 不进入 | 不产生 |
| `workspace-file.*` denied/failed | WorkspaceFileService（不变） | P0/P1 既有规则不变 | 不变 |
| `payload_summary` | 所有审计写入 | 仅白名单元数据（ruleId/reason、path/hash、shell sha/len/cwd、memory hash、命中 ids 不含正文、`action.*` 不写正文）；`report.export` 不写导出正文；`businessProvenance` 只写 code/toolName | `proposal.*` 仅 `{toolName,targetSystem}`；`export-log.json` 业务本地日志不含 base64（保留现有校验） |

- 计数口径：无二次确认普通外部写（engine）成功至多 `action.ask` + `action.approved` 2 条决策事件（不含 `gateway.*`/`connector.*`/`tool.read`/`target.*` provenance）；高危/覆盖二次确认同 actionId 追加不计入 2 条上限；`business-proposal` 不产生任何 `action.*`，不计入模型工具决策上限。P0b 不改 `audit` 表结构/归档策略，沿用 P1 已落实现。

### 5.3 安全边界

1. **唯一决策权威**：所有模型工具（本地/shell/connector/外部/专用/记忆/文档/知识/workflow tool step）在 Main 经 `ActionNormalizer → evaluatePolicy`；`ApprovalGate` 只存待决状态/UI 传输（业务 proposal.* 状态与审计）；渲染层与 Utility 不决策；`ExecutionAuthorization` Main-only、不在 RuntimeActionRequest/action payload。
2. **路径边界复用**：`report.export` 保存路径走 `ActionNormalizer.authorizeTarget`（同一 `classifyPath`：硬拒绝 → 凭据/配置段名高危 → TaskGrant 本体 → 其他高危根 → 信任目录/外部），保存对话框不豁免；**`scope==='input'` 明确拒绝只读输入写入（B3）**，允许写 scope 白名单 `workspace/scratch/trusted/external/high-risk`；`document.read` 路径复核同一分类与批准后身份/父链/reparse/硬链接/`.sparkii` 检查，且用 canonicalPaths 覆盖 `args.documents`（单文档约束）；硬拒绝目标不做「确认放行」。
3. **target/主体/隐私重校验**：外部工具执行前执行 `sessionPromptGuard`（local 与 remote 同）、`validateProposalTarget`/`teamTarget`/角色校验（remote；`contextHandoff` 跳过外层，由 `invokeTool` 内 `resolveImportTarget` 单次校验）、local principal/privacy/联系人约束；读后再次 guard（失败丢弃返回）；写后 guard 结果不改写已完成的写（不返回可重试失败，仅记录 `connector.guard-post-failed`，后续调用前置 guard 拒绝）；任何前置失败不写外部/local store。
4. **CAS/EXPIRED/失效/身份链**：`updateApprovedPayload` 基于 canonical approved proposal 对象身份做 CAS（`gate.ts:115-130`）；审批超时按 `proposal.timeoutMs` 真实过期（§2.3 N7）；任务撤销/owner/admission 变化/隐私脱敏/目标 identity、parent、payloadHash 变化任一发生即 `APPROVAL_INVALIDATED`/`TARGET_CHANGED`/`TASK_REVOKED`，不执行；二次确认 parentActionId/parentProposalId 双绑与 stale P1 拒绝对齐 §2.2.4；`CapabilityGateway` lease 5 分钟上限/一次性冻结指纹复核（`capability-gateway.ts:50-135`）。
5. **未声明工具**：生产 router 第 0 步按 profile `tools`（+启用 memory 工具）拒绝，workflow 再叠加子集校验；外部/连接器执行器 defense-in-depth 同源检查；`declaredToolsOf` 缺省兼容仅测试/旧 harness，生产静态测试保证传入。
6. **高危**：`platform.high-risk-confirm` 每次必问、两次点击、无「本会话允许」「信任此目录」；不做静默放行/记忆；红色警示文案固定（`HIGH_RISK_WARNING_COPY`，`apps/desktop/src/trust/present.ts:5-6`）；批准后仍复核目标身份才写。
7. **信任目录**：只对路径外部写 `platform.external-write` 生效（`runtime-action-router.ts:212-215`）；connector/plugin/personal/memory 写不提供也不接受 trust-dir；高危目录永远不能加入信任目录（P0 `trusted-dirs.ts` 保留）。
8. **`knowledge.fetch_document` 内部缓存**：仅允许固定 `<dataDir>/rag-cache` 下扩展名白名单+段名清洗+长度上限+descendant 断言路径，不使用通用 path 权限/不因 dataDir 高危弹窗；不得把缓存路径暴露为模型可控目标；缓存失败时不返回伪造路径。
9. **`personal.*` 本地 agent-data**：descriptor `local:true` → resource scope `plugin`、capability connector.invoke；store 访问由 `AgentDataService`/`tender-radar-personal-store.ts` 在 Main 完成；无信任目录按钮；只有一次/本会话允许此工具；审计无正文、scope `plugin`。
10. **`report.export` 内容与路径**：模型/ renderer 参数可含导出正文，但审计不存正文/base64；renderer `summary.path` 在 handler 入口剥离，模型 payload path 在 normalize 剥离，保存路径只取 Main 对话框返回值并经 canonical；合同导出路径由 Main 生成并经 fence；覆盖预览仅前 20 行且凭据不展示；备份位于 `<dataDir>/workspace-backups/...`（7 天清扫由 P0 既有 `workspace-backup.ts:81-86` 与启动清扫保留）；备份/原子写失败原文件字节不变。
11. **业务状态安全**：已批准 proposal 不走非法 denied/expired 转换；Gate 状态与审计由 `isApprovedExecutable`/`failApprovedExecution`/`completeApprovedExecution` 单点 CAS 写入（含 `!privacyRedacted && !containsValue`）；**仅 executor 通过 Main-only `request.state` 端口调用这些 API**，handler/`ContractExportService` 不得直接调用或改写 proposal map；business 路径零 `action.*`、engine 路径零 `connector.export.failed`。

### 5.4 明确不做范围（YAGNI）

1. 本 PR 只新增/修订本 spec 文档，不改任何代码、配置、测试或依赖。
2. 不改 P0/P1/P2 已落地的本地信任域/硬拒绝/高危/原子写/备份/审计分层/会话 JSONL 内容策略（除本 spec 明确列出的 P0b 迁移点）；不回退已有 P0/P1/P2 验收用例。
3. 不做新 OS 沙箱（AppContainer/Docker/WSL/VM）、不改 `HostShell`/Job Object/env 白名单/命令安全分级；不新增 MCP/codemode/网络域或外部服务注册。
4. 不重写业务确认 UI 交互：`workflow.approval`、`requestExportReport` 的 Gate 业务确认 UI、tender 渲染层 `ConfirmModal`、设置页确认框保持现有业务语义；仅更新 `requestExportReport` 返回错误形状/错误展示、`parentProposalId` 关联元数据与 `present` 按钮/文案复用；不做新的审批中心/UI 设计。
5. 不新增业务功能：不新增 tender/bid/contract/procurement 工具、不改业务算法/解析/外部服务协议/模型路由/登录；不改 `contract-review` 导出文件名规则/目录/`export-log.json` 格式；不改 tender privacy 规则/contact redaction/分析计费逻辑。
6. 不做审计归档浏览/清理、云审计上传/集中审计/跨设备信任目录同步/审计加密；不改 `audit.db` 表结构或 P1 迁移；不改 Pi 会话 JSONL 结构/导出/压缩；旧归档不重写。
7. 不做历史数据/旧会话/旧配置迁移之外的新迁移工具；不删除旧批准/审计历史；不做旧 `permission_mode` 数据清洗（P0 已保留列只读兼容）。
8. 不做旧 `propose`/`connectorRead` 协议长期双轨：它们只在 §4.1 Phase 1–4 临时灰度期保留，Phase 5 必须删除；不把灰度开关写进 settings/profile/用户可配项；旧 `reportConnector` handler 也仅在 Phase 0–4 供 legacy，Phase 5 退役。
9. 不把 `report.export` 保存路径改为模型/renderer 可选参数；不允许 renderer 传路径；不改 `reportConnector` 对外工具 schema（`packages/connectors/src/report/index.ts:79-106` 保持不变）。
10. 不调整 owner 定稿口径之外的高危目录清单、凭据规则、外部读 allow（2026-12-01 口径）与 P0 信任目录存储键/撤销语义；不新增未在评审中确认的审批 UI/业务策略。

## 6. 自查清单（按评审 B1–B14 / N1–N22 再核对）

- [x] **B1**：`connector-contract.ts` 显式修订（`ConnectorExportRequest`/`Result`/`ErrorCode`/`Audit`/`BindSavePathResult`/`CONNECTOR_AUDIT_EVENTS`）在 §2.2.4 逐项给出；执行上下文（proposal/action/grant/state/audit/assertOwner/bindSavePath）注入、结果路径/备份路径/canonicalProposalId、14 个错误码、合同导出 `export-service.ts` 改动与错误映射在 §2.2.4/§2.7/§2.8.2/§4.2 落地。
- [x] **B2**：report.export 单一权威身份链在 §2.2.4/§2.8.1 固定：engine `actionId` 恒为 A0、P2 新建 pending 带 `parentActionId/parentProposalId`、`validateApproval` 返回 `{action, canonicalProposal?}`（兼容旧 harness）、CAS `P2'/P1'` 后重新构造 `approvedAction/authorization/canonicalProposal`；business 同样以 `P_exec` 校验，stale P1 拒绝测试列入 P0b-A1/A12。
- [x] **B3**：保存路径硬拒绝显式包含 `scope==='input'`（rule `workspace.input-readonly`）与允许写 scope 白名单；P0b-A1/A12 增加 input 负向断言。
- [x] **B4**：business 已批准 proposal 不转入 denied/expired：新增 Gate `failApprovedExecution`/`completeApprovedExecution`（approved→failed/executed 合法转换），`P_exec` 定义、pending P2 由 Gate 写 denied/expired、P1 父级保持 approved、事件矩阵更新与真实 Gate 状态断言列入 §2.2.4/§5.1/§5.2/P0b-A8/gate tests。
- [x] **B5**：审计单一归属：`ConnectorExportAudit.engineAction` 适配器唯一写 action.*、executor via port + `audited` 防重；Gate 唯一写 proposal.*；`businessProvenance` 仅 provenance；精确事件序列与不双写断言列入 §2.3/§5.2/P0b-A1/A8。
- [x] **B6**：memory_forget 在 normalizer 绑定排序 `hitIds+hitDigest` 到 payload/payloadHash，预览来自 presentation，执行时重查比对集合与摘要，不一致 `MEMORY_TARGETS_CHANGED` 零删除；TOCTOU 回归列入 §2.2.2/§2.9/P0b-A11。
- [x] **B7**：非 win32/无 security memory 通过新增 `memory-action-gateway.ts` 走同一描述符/`evaluatePolicy`/broker/`executeMemoryToolAction`/审计，保持 origin/owner 校验与未声明/关闭拒绝；测试列入 §2.9/P0b-A11。
- [x] **B8**：`RuntimeActionHints` 在 `RuntimeActionRequest` 发送、Router 入口清洗但不入 action/payloadHash、经 execute 第 4 参 context.executionHints 转发到 `executeConnectorRead`/`executeDocumentRead`；视觉 PDF 断言列入 §2.3/§2.4/P0b-A10。
- [x] **B9**：§2.5 明确终态（Phase 5）与 Phase 0–4 过渡：旧 `bindProposalRequests`/`onProposal`/`decideApproval` legacy 分支保留至 Phase 5，入口守卫拒绝已迁移工具/未声明工具，不回退旧 propose；混合灰度回归列入 §4.1/P0b-A13。
- [x] **B10**：P0b-A5 静态断言拆分：`broker.route` 仅 3 处业务确认、`gate.submit` 仅 `workflow.ts` createBroker.request、`broker.request` 外部白名单为 `ipc.ts` engine requestApproval + 共享 `requestSecondaryExportConfirmation` helper + `workflow.ts` createBroker 内部/业务 route + 测试 mock；AST/文件+函数/导出名定位与可红测试列入 §2.7/§4.3。
- [x] **B11**：`profile-policy.ts` 的 `CAPABILITIES` 改派生自 `types.ts` 导出 `CAPABILITY_KINDS`（含 memory.read/memory.write）；`requireApproval:['memory.read','memory.write']` 规范化/升级测试及未知条目拒绝列入 §2.10/§4.2/P0b-A3。
- [x] **B12**：`requestExportReport` handler 构造 proposal 前剥离 renderer `summary.path`，`requestExportBindSavePath` 忽略任何 payload.path 强制弹保存框；负向断言列入 §2.8.2/P0b-A7。
- [x] **B13**：`declaredToolsOf` 为可选，缺省 compat 模式保持旧 harness 兼容，生产 `ipc.ts` 必传且空集合 fail closed；`validateApproval`/execute 兼容旧 harness；§4.2 明列 P0/P1 验收与 router harness 不改断言，P0b-A9 增兼容/生产/空集合断言。
- [x] **B14**：写操作前置 guard（local+remote）+local principal/privacy，读后 guard 失败丢弃返回，写后 guard 失败不改成功/不写 action.failed/不诱发重试，只记录 `connector.guard-post-failed` provenance；测试列入 §3.1/§5.1/P0b-A4；§2.2.4 的 `executeConnectorAction`/`executeConnectorRead` 契约已同步重写，且 contextHandoff 跳过外层 validateProposalTarget（R2-B8）。

### R2 阻塞项（11 条）逐条自查

- [x] **R2-B1**：新增 Main-only `ConnectorExecutionStatePort`（`assertExecutable`/`completeExecution`/`failExecution`，由 `ipc.ts` 用 `ApprovalGate` 实现并注入 `ConnectorExportRequest`/`ConnectorBindContext`）；`ConnectorExportResult` 失败分支携带 `kind/audited/canonicalProposalId?`、成功携带 `canonicalProposalId`；business 所有状态转换仅由 executor 通过 `request.state` 完成，handler/`ContractExportService` 只读结果；§2.2.4/§2.3/§2.4/§2.7/§2.8.2/§5.1/§5.2/P0b-A7/A8 一致。
- [x] **R2-B2**：`ConnectorExportErrorCode` 增加 `AUDIT_FAILED`、`ConnectorBindErrorKind` 增加 `pending-cancelled`/`audit-failed`；`ConnectorExportResult` 携带 `kind/audited`（AUDIT_FAILED 时 audited=false 且 Router 不再重写）；`businessProvenance.type` 具体化为 `execution.blocked|connector.export.failed|connector.export.completed`；`CONNECTOR_AUDIT_EVENTS` 更新并同步 `action-contract.test.ts`/P0b-A1/A8。
- [x] **R2-B3**：`validateApproval(action, resolution)` 不再引用 `outcome`，使用 `P1.risk` 并要求 `P1.risk===action.risk`；初次/二次/CAS 后/executor 入口强制 `!privacyRedacted && !audit.containsValue(proposal)` 与 `isApprovedExecutable`；`presentation` Main-only 随返回 action 保留且不入 hash；privacy-redacted/CAS 负向测试列入 P0b-A12。
- [x] **R2-B4**：Router `execute` context 扩展为 `{proposal, canonicalProposal, executionHints, assertOwner, assertTask, admission}`；明确 `context.proposal = validated.canonicalProposal ?? options.proposalOfApproval?.(approval.proposalId)`（生产 `ipc.ts` 传 `rt.gate.get`）；`assertOwner` 传入 `executeApprovedExport`/`executeConnectorAction/Read`/memory executor；P2 `broker.request` meta 用 `{sessionId,profileId,taskId:grant.taskId,admission}` + `assertOwner`；task/admission 替换负向测试列入 P0b-A7/A12。
- [x] **R2-B5**：`buildBusinessAction(proposal, grant)` 完整给出 id/subject/task/session/agent/profile/toolName/capability/approvalClass/resources/payload/payloadHash/risk/reason/`externalEffect:'connector'`/presentation；business lease 签发/消费断言列入 P0b-A7/A12。
- [x] **R2-B6**：`isApprovedExecutable`/`failApprovedExecution`/`completeApprovedExecution` 全部含 `!privacyRedacted && !containsValue`、hash/CAS 校验；仅 business audited 写 `proposal.failed/executed` 元数据（reason 截断 200）；审计失败抛 `GateError('AUDIT_FAILED')` 且不改 map；gate 测试列入 §4.2/P0b-A8。
- [x] **R2-B7**：`requestApproval` 的 `presentation` 消费契约固定在 §2.2.2（summary 优先级、previewLines/details/toolPres/buildApprovalPreview 顺序、100 行上限）；`ipc.ts:660-684` 列入改动，P0b-A1/A4/A11 断言 report.export 标题/章节、tender 成本文案、memory 命中行；N3/N20 同步。
- [x] **R2-B8**：§2.2.4 `executeConnectorAction`/`executeConnectorRead` 契约重写为：local+remote 前置 `sessionPromptGuard` + local principal/privacy + remote 非 handoff `validateProposalTarget`；contextHandoff 跳过外层由 `resolveImportTarget` 单次校验；读后 guard 失败丢弃返回，写后 guard 失败保持成功并仅写 `connector.guard-post-failed`；与 §3.1/§5.1/§5.3 完全一致。
- [x] **R2-B9**：§2.7、P0b-A5、§6 B10 统一 `broker.request` 外部调用白名单为 4 类：`ipc.ts requestApproval`、共享 `requestSecondaryExportConfirmation` helper（两个 bindSavePath 共用）、`workflow.ts` createBroker 内部/业务 route、测试 mock；AST 按文件+函数/导出名匹配，防误杀合法 P2。
- [x] **R2-B10**：清除不存在的 `resolveMemoryTargets` 字段，统一 `NormalizedToolDescriptor.bindMemoryForgetHits:true` + `ActionNormalizerOptions.resolveMemoryForgetTargets`；构造期缺 resolver 抛错；gateway 注入同一 resolver；新增共享审批校验 helper `validateEngineApproval`（approved/privacy/containsValue/requestId/payloadHash/risk/无 parentActionId；仅 once scope，session/trust-dir 拒 `INVALID_APPROVAL_SCOPE` + action.denied）；gateway/router 共用 `action-audit.ts`；N4 空命中 `noopReason` 跳过 requireApproval；N9 memory executor 返回 `ConnectorExecutionOutcome` failure 映射；测试列入 P0b-A11/§4.2。
- [x] **R2-B11**：gateway `broker.request` meta 固定 `{sessionId, profileId}` + `ownerAssert`（不传 synthetic taskId/admission，避免非 win32 `ownerActive` 拒），Gate proposal.taskId undefined；完整非 win32 forget 审批链（broker.request → decideApproval → gateway 校验 → executeMemoryToolAction）列入 P0b-A11；synthetic grant 过期 N7/N8 同步。

### R2 非阻塞项（N1–N22）收编（按 R2 报告编号）

- [x] **N1**：baseline 更新为 `origin/main af020c44`（说明行为基线 8f619870 与 radar 变更），物证按当前 main 复核；radar 相关引用按 af020c44 更新。
- [x] **N2**：`apps/desktop/electron/main/contract-review/export-ipc.ts`、`apps/desktop/electron/main/memory/tools.ts` 等相对路径已统一全路径。
- [x] **N3**：`presentation` 结构统一 `{summary,details?,previewLines?}`；requestApproval 的 summary 优先级与 previewLines→details→toolPres→buildApprovalPreview 顺序、100 行/300 字符上限固定在 §2.2.2；memory_forget/tender/report.export 断言列入 P0b-A1/A4/A11。
- [x] **N4**：memory_forget 空命中用 `noopReason:'memory-forget-empty'`，policy 固定 allow 并跳过 requireApproval（即使 profile 声明 memory.write/memory_forget）；测试列入 P0b-A11/§4.2。
- [x] **N5**：`CONNECTOR_AUDIT_EVENTS['business-proposal'].pendingCanceled` 增 `proposal.cancelled`；P1/P2 pending 被取消事件与测试覆盖；§5.2/Gate API 同步。
- [x] **N6**：`businessProvenance.type` 改为具体事件联合（`execution.blocked`/`connector.export.failed`/`connector.export.completed`）；成功事件贯穿 §2.2.4/§2.8.2/§5.2/P0b-A8。
- [x] **N7/N8**：gateway synthetic TaskGrant 完整字段（含 session/agent/workspace/roots/capabilities/expiresAt=max(60s, profile.timeoutMs+60s)）；`platformReady`/profilePolicy 缺失 fail closed；等待 profile timeout 300s 不误拒；测试列入 P0b-A11。
- [x] **N9**：`executeMemoryToolAction` 统一返回 `ConnectorExecutionOutcome`，`MEMORY_TARGETS_CHANGED`/owner/普通失败映射到 Router/gateway 唯一 `action.failed`/`action.denied`；provenance 失败测试列入 P0b-A11。
- [x] **N10**：§3.2/§4.1 P0b-2 同步修复 `apps/desktop/agents/bid-writing/security/roles.yaml` reviewer/admin `canApprove: ['write','high-risk']`，并纳入真实 profile report.export 审批验收。
- [x] **N11**：approval.yaml/schema 保持 `requireApproval:[]`+`timeoutMs`；bid-writing 注释重写、其余退役字段忽略、`CAPABILITY_KINDS` 派生同步 §2.10/§4.2。
- [x] **N12**：ApprovalInbox/P2 UI 断言列入 §4.2/P0b-A7：P2 pending 展示、P1 approved 不显示 pending、P2 拒绝只移除 P2、parent 字段不影响 `isPendingProposal`。
- [x] **N13**：§2.8.2/§4.2/§5.1 补充合同导出文件路径、`release` 仅在 executor 返回后 finally 调一次（成功/失败/抛错）及错误映射/state 所有权。
- [x] **N14**：`validateApproval` 旧 harness 兼容与 `context.proposal/canonicalProposal` 映射在 §2.2.4/§2.3/§4.2 固定；旧 harness 不涉及 report.export。
- [x] **N15**：Gate `fail/complete` 的 reason 截断/payloadSummary/失败语义固定在 §2.2.4；审计失败抛 `GateError('AUDIT_FAILED')` 且不改 map。
- [x] **N16**：§2.3 给出 engine 事件精确计数表（含二次通过后 CAS/技术失败 5 行），P0b-A1 引用同表；`AUDIT_FAILED` 不重复写。
- [x] **N17**：engine `event.action` 形状固定：初次事件原始 A0，二次/绑定/终态事件绑定后 action（id 仍 A0、payloadHash/risk 为最终值）；§2.2.4/§2.3/§2.8.1 一致；requestApproval presentation 断言补入。
- [x] **N18**：新增 `apps/desktop/electron/main/security/action-audit.ts` 共享审计 helper（router 与 gateway 共用）；§2.3/§2.9/§6 落地。
- [x] **N19**：§4.2 document-read 行加入检查现有 `documents.length>1` 调用/测试并在计划中明确单文档决定。
- [x] **N20**：memory_forget 预览 compact 200 字符/最多 5 行且经 Gate redact；审计只记 query hash/removed 数；测试列入 P0b-A11/§4.2。
- [x] **N21**：rag-open legacy 扁平路径同样做扩展名白名单/段长/descendant 校验（与分段路径同规，§3.4 补充）。
- [x] **N22**：P0b-A13 静态扫描明确排除 `write-tool-presentation.ts` 辅助、测试文件与业务 `connectorWriteProposal` 白名单，避免误伤。
- [x] **R2 自查**：11 条阻塞项均已在正文、测试与验收断言中闭环；与 `origin/main af020c44` 已落 P0/P1/P2 代码一致；无未定占位；仅修改本 spec 文件；PR #205 未 merge。
