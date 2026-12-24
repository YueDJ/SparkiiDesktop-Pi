# 专用智能体与外部工具纳入统一权限框架（P0b 独立设计）

日期：2026-12-24（P0b 第 1 版）
状态：待 owner 确认、待架构师只读评审；本文件只定义 P0b 设计契约，代码改动在后续实施计划中按阶段落地。
实施范围：P0b 独立实施「专用智能体与外部工具纳入统一权限框架」，覆盖 `tender-radar`、`bid-writing`、`contract-review`、`procurement-review`、`knowledge-qa`、平台 `memory_*` 工具、`document.read` / `knowledge.*` 连接器工具、`workflow` tool step、`report.export` 保存路径二次授权与 `connector-action-executor`。
基线：当前 `main`（`8f619870`，P0/P1/P2 已合入，PR #176 / #197）；P0 的 Task 18 已固化 `resourceArgs`、`deferredTarget: 'save-dialog'`、`connector.invoke`、`ConnectorActionExecutor` 契约（`packages/approval/src/security/connector-contract.ts:1-58`、`apps/desktop/electron/main/security/action-normalizer.ts:27-41,141-149,352-393`），本文直接引用这些现有代码与契约，不重复定义。
依据输入：
- 主 spec：`docs/superpowers/specs/2026-12-24-approval-audit-redesign-design.md` §3.1/§3.7/§4.1/§7/§8
- 架构师只读评审报告（B 部分）：`arch-review-approval.md` B.0–B.4
- 现状盘点报告（file:line）：`inventory-report.md`
- owner 定稿口径：`2026-12-24-approval-audit-final-decisions.md`
- 当前 main 代码复核（下文物证均按 `8f619870` 逐条复核）

口径说明：
1. 工作区外普通文件读继续按 2026-12-01 口径 allow（只读、0 ask）；P0b 不改 P0 已落地的信任目录、高危二次确认、硬拒绝、原子写/备份与审计分层规则，只把 connector/外部/专用智能体/记忆/文档/知识工具纳入同一决策链，并落实主 spec 已定义但依赖 P0b 的行为。
2. 所有权限决策仍只在 Main 的 `RuntimeActionRouter` + `ActionNormalizer` + `evaluatePolicy` 做；Pi extension、Utility 进程、渲染层不新增第二道审批闸。
3. 本文不包含代码改动；所有新增文件路径与修改文件路径都是后续实施计划的任务落点。

## 1. 背景与现状盘点

### 1.1 五个绕过点与平台旁路

当前 P0/P1/P2 已落地本地文件/shell/高危/审批记忆/审计分层，但 connector、外部业务工具、专用智能体写工具与记忆工具仍存在下列旁路，导致 `evaluatePolicy`、高危二次确认、`requireApproval`、会话记忆、信任目录与统一 `action.*` 审计对其不生效。

| 旁路 | 当前代码物证 | 直接后果 |
| --- | --- | --- |
| **B1：模型工具非 read 一律走 `propose` 旁路** | `packages/agent-host/src/pi-runtime-tools.ts:117-162`：main-hosted read 走 `opts.connectorRead`（`:117-142`），其余非 read 一律 `opts.propose(connectorWriteProposal(...))`（`:157-162`）；`packages/agent-host/src/tool-registry.ts:273-292` 把 `ctx.propose` / `ctx.connectorRead` 传给 `buildPiRuntimeTools`，未把 connector/外部工具纳入 `requestAction`。`memory_forget` 另走 `apps/desktop/electron/main/ipc.ts:818-833` 的平台特判分支，`apps/desktop/electron/main/memory/tools.ts:76-112` 再调 `deps.propose`（`:83-92`）。 | `report.export`、`tender.*` 写、`personal.*` 写、`bid.create_project`、`memory_forget` 从不进入 `RuntimeActionRouter`/`evaluatePolicy`；`pi-runtime-tools.ts:157` 没有 profile 声明工具校验。 |
| **B2：broker 直接 `gate.submit`，形成第二套审批** | `apps/desktop/electron/main/workflow.ts:76-135`：`broker.request` 直接 `rt.gate.submit(req, ...)`（`:78`），只做 `ownerActive`/超时与 `broker.decide`；`apps/desktop/electron/main/ipc.ts:889-909` 的 `bindProposalRequests` 仍把 Runtime 的 `proposal` 信封直接送 `broker.route`（`:905`）；`workflow.ts:693` 的 workflow `onProposal` 同样直接 `broker.route`。 | 模型/工作流提案绕开 `ActionNormalizer` 与策略；Runtime 仍保留一条无策略的 `proposal` 通道。 |
| **B3：`decideApproval` 自行发 lease / 执行** | `apps/desktop/electron/main/ipc.ts:5420-5628`：批准后自行弹保存对话框（`:5461-5482`）、`updateApprovedPayload` 写 path（`:5471`）、合同导出目标校验（`:5484-5510`）、拼装合成 `SecurityAction`（`:5520-5540`）、`capabilityGateway.issue`（`:5541`）、`capabilityGateway.execute`（`:5564-5579`）与 fallback 执行（`:5600-5614`）。 | 审批状态机与执行器耦合；`decideApproval` 没有路径分类/高危判定；`ConnectorActionExecutor` 的目标绑定、CAS 与复核被绕过。 |
| **B4：workflow tool step 直接执行/直接 route** | `apps/desktop/electron/main/workflow.ts:417-530`：`runTool` 的 read 分支直接调用 `executeDocumentRead`/`runMainKnowledgeSearch`/`tool.handler`（`:430-514`）；非 read 分支直接 `broker.route(connectorWriteProposal(...))`（`:516-529`）。 | 工作流 tool step 成为第二套策略旁路；read 分支连 `action.*` 审计与 profile 声明校验都没有。 |
| **B5：`report.export` 延后保存路径从未二次分类** | descriptor 已固化为 `deferredTarget:'save-dialog'`（`action-normalizer.ts:141-149,366-368`），但模型调用仍走 `propose`（`pi-runtime-tools.ts:157`）；`requestExportReport` 仍是 `broker.route` 业务提案（`ipc.ts:4809-4844`）；保存对话框后由 `decideApproval` 直接写入 payload 并调用 `rt.executor.execute`（`ipc.ts:5461-5482,5564-5579`），最终 handler 直接 `mkdir + temp + rename` 写任意 `outPath`（`packages/connectors/src/report/index.ts:49-74`，`handler` 在 `:62-75`）。 | 保存对话框选择 `<dataDir>`/`C:/Windows`/`.sparkii` 等不经过 `classifyPath`/高危二次确认；覆盖不展示旧文件摘要、不备份；`requestExportReport` 返回 `{ok:true, approved}` 前没有完整的保存框/高危/原子写语义与错误形状。 |

补充旁路：`ContractExportService` 的 `report.export` 业务提案经 `deps.propose` 调 `broker.route`（`ipc.ts:6308-6344`；`apps/desktop/electron/main/contract-review/export-service.ts:592-623`），执行同样依赖 `decideApproval`（B3）；P0b 必须把它纳入共享执行器的 `business-proposal` 路径，否则 `decideApproval` 去执行化后会无人落盘。

### 1.2 各 profile 工具与当前实际路径

所有专用 profile 的生效工具来自 `agent/tools.yaml`（`packages/config/src/loader.ts:59,81`；`apps/desktop/electron/main/agent-registry.ts:33-54` 的 `tools ?? manifest.capabilities.tools ?? []`），不是 `manifest.capabilities.tools`。当前 `security/approval.yaml` 全部已收敛为 `requireApproval: []` + `timeoutMs: 300000`（如 `apps/desktop/agents/tender-radar/security/approval.yaml:1-2`、`apps/desktop/agents/bid-writing/security/approval.yaml:10-11`），schema 只解析这两个字段（`packages/config/src/schema.ts:57-65`、`apps/desktop/electron/main/security/profile-policy.ts:29-45`）。

| Profile | 工具（`agent/tools.yaml`） | 当前实际路径 | 当前审批/边界结论 |
| --- | --- | --- | --- |
| **bid-writing** | 本地 `read, ls, write, edit, delete, move`；连接器 `document.read, knowledge.search, report.export`（`apps/desktop/agents/bid-writing/agent/tools.yaml:1-10`） | 本地文件工具走 `requestAction` → Main `RuntimeActionRouter` → `evaluatePolicy`（`packages/agent-host/src/coding-tools.ts:289-327`、`workspace-tools.ts:113`、`tool-registry.ts:125-160`）；`document.read`/`knowledge.search` 走 `connectorRead` → `handleConnectorRead`（`ipc.ts:2412-2434,2580-2800`），`document.read` 另经 P0 过渡的 `authorizeDocumentReadPaths`（`security/document-access.ts:12-52`）；`report.export` 走 B1 propose → B2 broker → B3 `decideApproval` 保存框直写（`ipc.ts:5420-5628`、`report/index.ts:49-74`）。 | 区内本地 CRUD allow；外部目录写 P0 已改 ask（主 spec P0）；`report.export` 当前 ask 但不经 `evaluatePolicy`，`workspaceBoundary` 已退役而 `bid-writing/security/approval.yaml:6-9` 注释仍写「P0b will wire it」；`approval.yaml` 的旧 strict 声明已不生效。 |
| **contract-review** | `document.read, knowledge.search, report.export, read`（`apps/desktop/agents/contract-review/agent/tools.yaml:1-4`；manifest 只有前三个，`manifest.yaml:14`） | `read` 本地 router；`document.read`/`knowledge.search` 走 `handleConnectorRead`；模型 `report.export` 走 B1–B3；渲染层「合同导出」走 `ContractExportService` 的 `propose` → `broker.route(auditMode:'business-proposal')`（`contract-review/export-service.ts:592-623`、`ipc.ts:6308-6344`）→ B3 执行；`verifyContractExportWorkspaceTarget` 仅在 `decideApproval` 内执行（`ipc.ts:5484-5510`）。 | 无本地写；`report.export` 已 ask 但策略/高危/保存路径边界不生效；`document.read` P0 过渡期对 trusted/external/high-risk 拒绝（`document-access.ts:31-47`）。 |
| **procurement-review** | 同 contract-review：`document.read, knowledge.search, report.export, read`（`apps/desktop/agents/procurement-review/agent/tools.yaml:1-4`） | 和 contract-review 共用 `handleConnectorRead`、`propose`/`decideApproval` 与 `ContractExportService` 代码路径。 | 同 contract-review；无自有写工具。 |
| **tender-radar** | 16 个外部工具：读 `tender.search, tender.get, analysis.get, news.list, sources.health, knowledge.search, personal.notes.get, radar.view.get`；写/高危 `tender.generate_analysis(high-risk), tender.claim, tender.status, tender.feedback, personal.notes.save, personal.manual.update, personal.followup, bid.create_project`（`apps/desktop/agents/tender-radar/agent/tools.yaml:1-17`；声明见 `packages/connectors/src/tender-radar/tools.ts:14-201`） | 读工具：`connectorRead` → `handleConnectorRead` 外部读分支（`ipc.ts:2593-2614`）→ `externalServices.invokeTool`（`external-service.ts:1395-1505`），含 `sessionPromptGuard`（`external-service-registration.ts:127-206`）与 `validateTarget`/`teamTarget`（`external-service.ts:1255-1300`）；写/高危：B1 `propose` → B2 broker → B3 `decideApproval` 合成 `connector.invoke` action（`ipc.ts:5520-5540`）→ lease → `guardApprovedExternalTarget`（`ipc.ts:5394-5418`）→ `externalServices.invokeTool`；`personal.*` 本地写由 `localExecutor`（`external-service.ts:1404-1411`、`tender-radar-local-tools.ts:12-120`）写 `agent-data`；`bid.create_project` 走 `contextHandoff`（`external-service.ts:1467-1503`）。 | 读工具 0 ask 但无引擎决策/`action.*`；写工具已 ask 但未经 `evaluatePolicy`，无法「本会话允许此工具」、无 `requireApproval`、无统一高危规则；`action-normalizer.ts:157-179` 的 `externalToolDescriptors` 未填 `resourceArgs`，target 不在 action resources 中。 |
| **knowledge-qa** | `knowledge.search, knowledge.fetch_document`（`apps/desktop/agents/knowledge-qa/agent/tools.yaml:1-3`） | 两者都是 `knowledgeConnector` 的 `sideEffect:'read', host:'main'` 工具（`packages/connectors/src/knowledge/index.ts:70-111`），走 `handleConnectorRead`（`ipc.ts:2615-2626,2744-2800`）；`knowledge.fetch_document` 内部经 `cacheRagFile`（`ipc.ts:2538-2578`）调用 `fetchAndCacheDocument` 写 `<dataDir>/rag-cache`（`ipc.ts:2563-2570`、`rag-open.ts:20-28`）。 | 当前 0 ask；无模型写文件工具；唯一「写」是平台内部 `rag-cache`，接入统一引擎后必须仍为平台受信 allow，不能按 `<dataDir>` 高危触发二次确认。 |
| **general（参照）** | `read, ls, grep, find, bash, edit, write, delete, move`（`apps/desktop/agents/general/agent/tools.yaml:1-9`） | 已由 P0 走统一 `requestAction`/router/`workspace-executor`/`host-shell`；`memory_*` 由 `saddle.ts:7,20` 平台追加，但 `memory_forget` 仍走 B1/`ipc.ts:818-833` 特判。 | P0b 不改 general 本地/shell 行为；只迁移 `memory_*` 与 `workflow` tool step（若 general 有 workflow）并收口未声明工具。 |

### 1.3 当前统一引擎缺口（P0b 要补的具体代码位置）

1. `externalToolDescriptors`（`action-normalizer.ts:157-179`）已生成 capability/approvalClass/risk，但**没有**从 `ExternalToolDefinition` 带出 `resourceArgs`，也不区分 local 工具的 `plugin` scope；实际 `normalize` 对无 pathArgs/resourceArgs 的外部工具得到 `resources: []`（`action-normalizer.ts:364-393`）。
2. `evaluatePolicy` 的 `evaluateBase` 对「非路径/空资源 fs.read / connector.invoke」会落到末尾 `platform.capability-not-granted` deny（`packages/approval/src/security/policy.ts:55-57,108-123`）；`human_required` 分支对非路径动作只给 `ask` + `memoryEligible:'session-tool'`（`:108-116`），没有 connector 读 allow 规则、没有 memory capability 规则、没有 `document.read` 的 `pathListArgs` 归一化。
3. `platformReadyFor` 只允许 `fs.read`/`fs.write`/`process.exec`（`apps/desktop/electron/main/runtime.ts:605-611`），`connector.invoke` 与 memory capability 会先被 `platform.not-ready` 拒绝（`policy.ts:165-167`）。
4. `RuntimeActionRouter` 归一化前没有「工具是否在当前 profile `tools` 声明」校验；当前只有 `handleConnectorRead` 的外部读分支检查 `rt.agentOf(profileId).tools.includes(req.toolName)`（`ipc.ts:2596-2597`），本地 `requestAction` 伪造工具名可绕过。
5. `memory_*` 在 `ipc.ts:818-833` 被特判绕开 router，`handleMemoryToolAction` 仍依赖 `propose`（`memory/tools.ts:19,83-92`），与主 spec「memory_forget 决策由引擎写 `action.*`」不一致。
6. `document.read` 的 P0 过渡实现 `authorizeDocumentReadPaths` 明确拒绝 high-risk/trusted（`document-access.ts:21-47`）；P0b 需按主 spec §8 第 11 条改为统一引擎判定 + 批准后身份复核。
7. `report.export` 的执行没有走共享 `workspace-backup.ts:29-51` 与 `atomic-file.ts:20-71`，`reportConnector` 自己 `writeFileAtomic`（`report/index.ts:49-74`）；`ConnectorActionExecutor`/`ConnectorExportRequest`/`CONNECTOR_AUDIT_EVENTS` 契约已存在（`packages/approval/src/security/connector-contract.ts:1-58`）但无实现文件；`decideApproval` 仍承担执行（B3）。

### 1.4 诊断结论

1. P0/P1/P2 完成了本地信任域、单一决策引擎骨架、审计分层与内容策略；P0b 是「把已存在的外部/连接器/专用工具/记忆/文档读入口逐一接到同一个 Main 决策与执行编排上」，不是新增第二套权限。
2. `ConnectorActionExecutor` 必须落地为 `report.export`、外部/连接器工具与 `document.read` 的统一执行器，且 `decideApproval` 只留状态决策；否则 `report.export` 保存路径、隐私/目标复核、审计模式都会继续分裂。
3. 所有 profile 迁移不改变既有读工具 0 ask 基线；写/高危工具原本已是 ask（propose），P0b 后只是改由引擎决策并补齐高危/记忆/审计边界；不会出现新的模型写工具从免审变 ask。

## 2. 目标架构

### 2.1 单一主链

```text
Pi tool（本地/连接器/外部/专用智能体/记忆）
  → RuntimeActionRequest（统一信封；executionHints 只作执行提示，不参与策略与 payloadHash）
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
          memory executor（memory.read / memory.write）
      → action.* 安全审计（ask/approved/denied/allowed/failed；无 action.executed）
```

### 2.2 类型与描述符契约

#### 2.2.1 `packages/approval/src/security/types.ts`

- `CapabilityKind` 增加 `'memory.read'` 与 `'memory.write'`（`types.ts:3-9`）：`memory_search` 用 `memory.read`，`memory_remember`/`memory_forget` 用 `memory.write`。主 spec §3.1 只点名 `memory.write`，本 spec 补齐 `memory.read`，避免把记忆工具伪装成 `fs.read`；`memory_forget` 仍按主 spec 用 `memory.write`。
- 保留现有 `ResourceKind` 的 `'connector-target'`、`'memory'` 与 `ResourceScope` 的 `'plugin'`（`types.ts:31-49`）；P0b 首次实际使用它们：
  - 远程外部工具 target 资源：`{ kind:'connector-target', value:'connector-target:<targetId>', scope:'external' }`；
  - `personal.*` / `radar.view.get` 等本地 agent-data 工具：`scope:'plugin'`；
  - `memory_*`：`{ kind:'memory', value:'memory', scope:'external' }`（按主 spec §3.1）。
- `SecurityAction` 保持 Main 重建；不增加任何可被 Runtime 设置的授权字段；`ExecutionAuthorization`（`types.ts:136-140`）仍是 Main-only `{ approvedHighRisk, actionId, approvedPayloadHash }`。
- `PolicyOutcome.memoryEligible` 沿用 `'session-shell' | 'session-tool' | null`（`types.ts:120-128`）；`high-risk` 永远 `null`。

#### 2.2.2 `apps/desktop/electron/main/security/action-normalizer.ts`

在现有 `NormalizedToolDescriptor`（`action-normalizer.ts:27-41`）与 `externalToolDescriptors`（`:157-179`）上做如下扩展，保留既有 `pathArgs`/`resourceArgs`/`deferredTarget` 字段语义：

```ts
export interface NormalizedToolDescriptor {
  toolName: string;
  capability: CapabilityKind;
  approvalClass: ActionApprovalClass;
  risk: SecurityRisk | ((args: Record<string, unknown>) => SecurityRisk);
  pathArgs?: string[];
  pathListArgs?: string[];          // 新增：数组参数内每个字符串都走 classifyPath（document.read 的 documents）
  resourceArgs?: string[];           // 既有：connector-target 资源
  deferredTarget?: 'save-dialog';    // 既有：report.export
  fixedResources?: ResourceRef[];    // 新增：memory_* 等固定资源
  resourceScope?: 'external' | 'plugin'; // 新增：资源默认 scope；本地外部工具为 plugin
  presentation?: { summary: string; details?: string[] }; // 新增：Main 可信展示文案（取自 ExternalToolDefinition.approval）
  processName?: string;
  externalEffect?: string;
  reason: string;
}
```

- `SecurityAction` 增加 Main-only 展示字段 `presentation?: { summary: string; details?: string[] }`（由 descriptor 复制，不进入 `payloadHash`/`actionFingerprint`；Runtime 不可设置，`fingerprint.ts:8-30` 已只哈希安全字段）。`externalToolDescriptors` 将 `definition.approval` 复制为 `presentation`（`tender.generate_analysis` 的 `生成团队详评`/成本提示保留）；`ipc.ts:660-684` 的 `requestApproval` 用 `action.presentation ?? writeToolPresentation(action.toolName, action.payload)`（`packages/agent-host/src/write-tool-presentation.ts:84-104`）生成 summary/preview，并叠加 `buildApprovalPreview(action)` 的路径/旧文件/其他工作区提示，保留现有「导出《title》」、章节预览、合同导出摘要与 tender 高危说明文案。

- `externalToolDescriptors(definitions)`（`action-normalizer.ts:157-179`）：
  - **所有外部服务工具统一 `capability: 'connector.invoke'`**（包括 `definition.local === true` 的 `personal.*`/`radar.view.get`），不再把 local 写映射成 `fs.write`、local 读映射成 `fs.read`，从而避免它们误入路径工具/信任目录分支；
  - `approvalClass`：`definition.sideEffect === 'read' ? 'auto' : 'human_required'`；
  - `risk`：`definition.sideEffect`（`read` / `write` / `high-risk` 原样保留，`tender.generate_analysis` 为 `high-risk`）；
  - `externalEffect: 'connector'`；`resourceScope: definition.local ? 'plugin' : 'external'`；`resourceArgs: definition.resourceArgs`；
  - 若归一化后仍无任何资源（如 `news.list`、`sources.health`、`tender.search`、`radar.view.get`、`knowledge.*`），且 descriptor `externalEffect === 'connector'`，`normalize` 追加固定 connector 资源 `{ kind:'connector', value: descriptor.toolName, scope: descriptor.resourceScope ?? 'external' }`（`action-normalizer.ts:364-393` 之后）；
  - `resourceArgs` 生成的 `connector-target` 资源使用 `scope: descriptor.resourceScope ?? 'external'`（`action-normalizer.ts:388-392` 修改），不再硬编码 `external`。
- `packages/connectors/src/external-tools.ts:4-13` 的 `ExternalToolDefinition` 增加可选 `resourceArgs?: string[]`；`packages/connectors/src/tender-radar/tools.ts:14-201` 为所有含 `targetTenderId` 参数的工具声明 `resourceArgs: ['targetTenderId']`：`tender.get`、`analysis.get`、`tender.generate_analysis`、`tender.status`、`tender.claim`、`tender.feedback`、`personal.notes.get`、`personal.notes.save`、`personal.manual.update`、`personal.followup`、`bid.create_project`；无 target 的工具不声明。
- 新增平台连接器/记忆描述符常量 `PLATFORM_CONNECTOR_DESCRIPTORS`（定义在 `action-normalizer.ts` 并合并进 `runtime.ts:650-653` 的 `toolDescriptors`）：
  - `document.read`：`capability:'fs.read'`、`approvalClass:'auto'`、`risk:'read'`、`pathListArgs:['documents']`、`reason:'读取工作区/输入/信任目录/外部文档'`；
  - `knowledge.search`：`capability:'connector.invoke'`、`approvalClass:'auto'`、`risk:'read'`、`externalEffect:'connector'`、`resourceScope:'external'`、`reason:'检索知识库'`；
  - `knowledge.fetch_document`：同 `knowledge.search`，`reason:'读取知识库原文（内部缓存写入为平台受信）'`；
  - `memory_search`：`capability:'memory.read'`、`approvalClass:'auto'`、`risk:'read'`、`fixedResources:[{ kind:'memory', value:'memory', scope:'external' }]`；
  - `memory_remember`：`capability:'memory.write'`、`approvalClass:'auto'`、`risk:'write'`、同一 memory 资源；
  - `memory_forget`：`capability:'memory.write'`、`approvalClass:'human_required'`、`risk:'high-risk'`、同一 memory 资源。
- `DEFAULT_TOOL_DESCRIPTORS` 中 `report.export` 保持现状（`action-normalizer.ts:141-149`）：`capability:'connector.invoke'`、`approvalClass:'human_required'`、`risk:'write'`、`deferredTarget:'save-dialog'`、`externalEffect:'connector'`，无 `pathArgs`；其归一化只产生 `{kind:'connector', value:'report.export', scope:'external'}`（`action-normalizer.ts:366-368`）。
- 新增 `ActionNormalizer.authorizeTarget(target, grant): Promise<ResourceRef>`（`action-normalizer.ts:331-337` 接口）供 `report.export` 保存路径二次分类使用；实现直接复用 `classifyPath`（`:216-329`）；原 `authorizeRead` 保持为同一实现别名，`document-access.ts` 的旧调用改走新校验入口。
- `normalize` 的 `pathListArgs` 行为：参数必须为非空字符串数组（缺失/空数组/空元素抛 `ActionNormalizationError('INVALID_TARGET', 'missing path list argument: <name>')`），每个元素经 `classifyPath` 生成一个 `kind:'path'` 资源，并保留原顺序。
- 保留现有 `UNKNOWN_TOOL` 行为（`action-normalizer.ts:353-359`）；**profile 声明校验在 router 第 0 步先做**，描述符表仍是 Main 全量可信描述符，不按 profile 裁剪，防止伪造工具名走到 probe。

#### 2.2.3 `connector.invoke` 语义（统一外部业务工具）

- 适用：所有 `ExternalToolDefinition`（远程 `tender.*`、`bid.create_project`；本地 `personal.*`、`radar.view.get`；`knowledge.search`、`knowledge.fetch_document`）与 `report.export`；本地路径/shell 工具仍用 `fs.read`/`fs.write`/`process.exec`。
- `resources`：
  - 有 `resourceArgs` 的工具有一个或多个 `connector-target` 资源（`value` 前缀固定 `connector-target:`，`scope` 为 `external || plugin`）；
  - 无 target 参数的工具由 normalizer 补固定 connector 资源（`value: toolName`，`scope` 按 descriptor）；
  - `report.export` 为固定 connector 资源 `value: 'report.export'`、`scope:'external'`，批准后保存路径另由 `bindSavePath` 绑定为额外 path 资源并更新 payloadHash。
- 策略语义（`packages/approval/src/security/policy.ts`）：
  - **connector 读 allow**：`capability === 'connector.invoke' && approvalClass === 'auto'` 且所有资源 `kind ∈ {'connector','connector-target'}`、`scope ∈ {'external','plugin'}` → `allow`，`ruleId: 'platform.connector-read'`（不写 `action.allowed`，见 §5.2；失败/拒绝写 `action.denied`/`action.failed`）。`document.read` 走既有 `fs.read` 路径规则（`workspace.read` / `trusted.read` / `workspace.read-outside`）。
  - **connector 写 ask**：`capability === 'connector.invoke' && approvalClass === 'human_required'` 且非高危 → 沿用 `evaluateBase` 的 `human_required` 分支 `ruleId:'platform.human-required'`，`memoryEligible: resources.every(kind !== 'path') ? 'session-tool' : null`（现有 `policy.ts:108-116`）；非路径 connector 工具因此得到「拒绝 / 仅本次（允许一次）/ 本会话允许此工具」；不产生 trust-dir（`runtime-action-router.ts:212-215` 仅允许 `ruleId === 'platform.external-write'` 使用 trust-dir，且 `present.ts:64` 只在 `capability==='fs.write' && resourceKind==='path'` 显示「信任此目录」）。
  - **高危**：`risk === 'high-risk'` 的非路径动作走既有 `nonPathHighRisk` 分支（`policy.ts:169-186`）→ `ask` + `ruleId:'platform.high-risk-confirm'`、`risk:'high-risk'`、`memoryEligible:null`；`tender.generate_analysis` 与 `memory_forget` 均由此触发高危二次确认。
  - **记忆 allow**：`capability ∈ {'memory.read','memory.write'} && approvalClass === 'auto'` 且所有资源 `kind === 'memory'`、`scope === 'external'` → `allow`，`ruleId:'platform.trusted-memory'`（不写 `action.allowed`；保留 `memory.*` provenance）。
  - `requireApproval` 仍按现有 `evaluatePolicy` 顺序只在基础 `allow` 之后升级为 `ask`（`policy.ts:198-209`，方案甲，见 §2.10）。
- `platformReadyFor`（`runtime.ts:605-611`）增加 `connector.invoke`、`memory.read`、`memory.write`；`ipc.ts` actionRouter 的 `platformReady` 包装再要求：`connector.invoke` 时 `rt.externalServices` 已装配，`memory.read/memory.write` 时 `rt.memory` 已装配且该 session `memoryEnabledFor(profileId)` 为真；不满足则 `platformReady:false` → `deny platform.not-ready`（fail closed）。

#### 2.2.4 `ConnectorActionExecutor` 与 `ExecutionAuthorization` 契约

直接实现 P0 已固化的 `packages/approval/src/security/connector-contract.ts:1-58`，不改变现有导出类型；新增实现文件 `apps/desktop/electron/main/security/connector-action-executor.ts`：

- 既有导出契约（必须原样满足）：
  - `ConnectorAuditMode = 'engine-action' | 'business-proposal'`；
  - `ConnectorExportErrorCode` 8 个错误码：`EXPORT_PATH_CANCELED`、`TARGET_DENIED`、`EXPORT_HIGH_RISK_DENIED`、`EXPORT_OVERWRITE_CANCELLED`、`BACKUP_FAILED`、`ATOMIC_WRITE_FAILED`、`APPROVAL_INVALIDATED`、`IO_FAILED`；
  - `ConnectorExportResult = { ok:true } | { ok:false, error:{ code, message } }`；
  - `ConnectorExportRequest = { proposal, auditMode, bindSavePath(action): Promise<{ok:true, canonicalPath, approvedAction, authorization} | {ok:false,error}> }`；
  - `ConnectorActionExecutor.executeApprovedExport(request): Promise<ConnectorExportResult>`；
  - 审计事件矩阵 `CONNECTOR_AUDIT_EVENTS`（`connector-contract.ts:47-57`）锁定：
    - `engine-action`：取消/拒绝 → `action.denied`；失败 → `action.failed`；成功 → 不再写 `action.approved`（引擎批准时已写）；
    - `business-proposal`：取消/拒绝/超时 → `proposal.denied`/`proposal.expired` + `execution.blocked`；失败 → `proposal.failed` + `connector.export.failed`；成功 → `proposal.executed` + `connector.*` provenance；**永不写任何 `action.*`**。
- 实现额外导出 Main-only 方法（不改变 `ConnectorActionExecutor` 公共契约）：
  ```ts
  export type ConnectorExecutionOutcome =
    | { result?: unknown }
    | { failure: { decision: 'denied' | 'failed'; code: string; message: string; ruleId: string } };
  export interface MainConnectorActionExecutor extends ConnectorActionExecutor {
    executeConnectorAction(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization): Promise<ConnectorExecutionOutcome>;
    executeConnectorRead(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization, hints?: RuntimeActionHints): Promise<ConnectorExecutionOutcome>;
  }
  ```
  - `executeConnectorAction`：处理外部服务/连接器写（`tender.*` 写、`bid.create_project`、`personal.*`、合同/报告以外的 connector 工具）：校验已声明 profile、`grant` 未过期、origin/owner→ 对远程工具先做 `sessionPromptGuard`（`external-service-registration.ts:127-206`）与 `externalServices.validateProposalTarget`（`external-service.ts:1292-1300`）目标/主体复核 → `capabilityGateway.issue(action, grant)`（`capability-gateway.ts:50-84`，需要 `action.externalEffect`，描述符已设 `'connector'`）→ `capabilityGateway.execute`（`:120-135`）内调用 `externalServices.invokeTool(serviceId, action.toolName, action.payload, 'session:' + action.sessionId)`（`external-service.ts:1395-1505`）→ 执行后再次 `sessionPromptGuard`；失败返回 `failure`（由 router 写 `action.failed`）；成功返回 `{ result }`。`executeConnectorAction` 不重复写 `action.approved`。
  - `executeConnectorRead`：处理 `document.read` / `knowledge.search` / `knowledge.fetch_document` 与外部读工具（`tender.*` 读、`personal.*` 读、`radar.view.get`）：
    - `document.read`：用新 `verifyDocumentReadTargets(action, grant, probe, auth)`（改写 `security/document-access.ts`）按 action 的 path 资源做硬拒绝/高危批准/身份与父链/`reparse`/硬链接/`.sparkii` 复核，返回 canonical paths 后调用 `executeDocumentRead`（`document-read.ts`）；高危目标缺 `auth.approvedHighRisk === true` 返回 failure `HIGH_RISK_UNAPPROVED`；不再使用 P0 的 `SCOPE_DENIED/HIGH_RISK_DENIED` 过渡拒绝；
    - `knowledge.search`：复用抽取自 `ipc.ts:2744-2800` 的 `runMainKnowledgeSearch` 逻辑（保留 `persistDefaultDataset`、grounding turn 与 `tool.read` provenance）；
    - `knowledge.fetch_document`：调用抽取自 `ipc.ts:2538-2578` 的 `cacheRagFile`，固定写入 `<dataDir>/rag-cache/<backend>/<safeDataset>/<safeId><ext>`（`rag-open.ts:20-28` 的段名清洗不变）；该内部缓存写属于平台受信实现细节，不生成 path 资源、不经过 `classifyPath`、不因 `<dataDir>` 高危触发确认；
    - 外部读工具：保留 `sessionPromptGuard` 前后校验与 `externalServices.invokeTool`（含 `teamTarget`/角色校验、local principal 校验），失败返回 failure；
    - 保留 `tool.read` 等 provenance；不写 `action.approved`。
  - `executeApprovedExport` 的流程固定见 §2.8。
- `ExecutionAuthorization` 绑定时机（消解主 spec/计划遗留歧义）：
  - `engine-action` 模型路径：初次 action 的 auth 由 router 在批准并 `validateApproval` 后构造；`report.export` 保存路径经 `bindSavePath` 二次确认并调用 `gate.updateApprovedPayload(canonicalProposal, boundPayload)` 成功（CAS）后，**由 Main 路由器/`bindSavePath` 回调重新构造**绑定新 `actionId + approvedAction.payloadHash` 的 `ExecutionAuthorization` 并随 `{approvedAction, authorization}` 交给 executor；Runtime 永远接触不到/不能设置 auth。
  - `business-proposal` 路径：由 Main 的 `executeApprovedExport`/调用方在 Main 内构造并校验 auth，不经过 Runtime、不写入 proposal payload。
- `report.export` 二次确认关联（消解计划遗留歧义）：
  - `Proposal` 现有字段 `parentProposalId?: string`、`parentActionId?: string`（`packages/approval/src/proposal.ts:41-44`）保持；
  - `engine-action` 二次确认（高危/覆盖）**新建** pending Gate proposal（新 `id`/`requestId`，`parentActionId = 原 action.id`，`parentProposalId = 原 proposal.id`，`payload = boundPayload`，显式带入 `timeoutMs = 原 proposal.timeoutMs`，`preview` 为旧文件摘要/预览），不覆盖原 approved proposal；`validateApproval` 对二次确认同时校验 `parentActionId === 原 action.id` 与 `parentProposalId === 原 proposal.id`，并保持 `requestId` 自由新值；
  - `business-proposal` 二次确认同样新建 Gate proposal（新 `id`/`requestId`，`parentProposalId = 原 proposal.id`，继承 `timeoutMs`、`preview`、`risk`，`auditMode:'business-proposal'`，`executionMode:'proposal'`），原 proposal 保持 approved 不复用为 pending；UI 用 `ApprovalInbox`/`HighRiskApprovalDialog`/`ApprovalCard` 正常展示新 pending，`parentProposalId`/`parentActionId` 仅作关联元数据（`isPendingProposal` 忽略新字段，`apps/desktop/src/trust/ApprovalInbox.tsx:27-31` 兼容）。

### 2.3 Router 决策与执行顺序（固定）

`RuntimeActionRouter.route`（`apps/desktop/electron/main/security/runtime-action-router.ts:317-509`）在现有步骤上固定为：

```text
0. lifecycle/owner/admission 校验（失败 deny）→ 当前 profile 工具声明校验（失败 deny
   ruleId: profile.tool-not-declared，code: TOOL_NOT_DECLARED；写 action.denied 元数据）
1. ActionNormalizer.normalize（Main 可信描述符重建 action，失败 ACTION_NORMALIZATION_FAILED）
2. 硬拒绝：critical/scope/hardDenyReason/trustAnchor、hardDenyRule、plan mode 非读、
   platformReady=false → deny（action.denied）
3. 高危（一）：高危段名/资源 highRiskReason/scope high-risk（对 workspace/input/scratch/
   trusted/external/plugin 一律生效）与非路径 action.risk==='high-risk' → ask(strong)
   ruleId: platform.high-risk-confirm, risk:'high-risk', memoryEligible:null，跳过一切记忆/信任
4. 基础策略（evaluateBase）：
   - fs.read 路径规则（workspace/trusted/外部读 allow；input 只读；高危已在第 3 步截住）
   - fs.write 路径规则（workspace/scratch/trusted allow；external ask platform.external-write；
     input deny；高危已截住）
   - process.exec shell 分级（既有 P0）
   - connector.invoke auto 读 → allow platform.connector-read
   - memory.read/memory.write auto → allow platform.trusted-memory
   - approvalClass human_required 非路径 → ask platform.human-required, memoryEligible:'session-tool'
   - 其他未授权 → deny platform.capability-not-granted
5. profile 收紧 requireApproval：仅当第 4 步结果为 allow 且命中 capability/toolName →
   升级 ask ruleId:'profile.require-approval', memoryEligible:null（方案甲）
6. 审批记忆：仅非高危、非 requireApproval 的 ask 按会话记忆 allow（shell/session-tool）
7. 执行前 revalidate（路径 identity/parent；连接器目标/隐私/owner）与 payloadHash 校验；
   失败 action.denied/action.failed
8. 批准后 validateApproval：按 requestId/actionId、payloadHash、executionMode、auditMode、
   parentActionId/parentProposalId 严格匹配，返回 canonical action
9. Main-only ExecutionAuthorization{approvedHighRisk, actionId, approvedPayloadHash}
10. 分派执行器（§2.4）；成功返回 executed，业务拒绝/失败按 execute 返回的 failure 写
    action.denied/action.failed（不写 action.executed）；action.allowed 仅对非零审计 allow 规则写
```

- 审批记忆 key（`approval-memory.ts:15-37`、`runtime-action-router.ts:377-411`）：`session-tool` 使用 `sessionId + toolName + action.resources[0]?.value ?? ''`；对带 target 的外部工具（如 `tender.status`）resourceKey 为 `connector-target:<targetId>`，因此「本会话允许此工具」按工具+目标记住，换 target 需再次确认；无 target 资源（如 `personal.*` 也有 target；`report.export` 为 `report.export`）的 key 是固定 connector value。`requireApproval` 与高危 `memoryEligible:null`，永不进入会话记忆；trust-dir 仅 `platform.external-write` 路径外部写可走（`runtime-action-router.ts:212-215`）。
- `action.allowed` 零审计 allow 规则集合（`runtime-action-router.ts:103-109`）增加 `'platform.connector-read'`、`'platform.trusted-memory'`，保留既有 `workspace.read/workspace.crud/trusted.read/trusted.crud/task-grant`；其余非零 allow 仍写 `action.allowed`（例如 `document.read` 外部路径沿用 `workspace.read-outside`）。

### 2.4 执行器分派

`ipc.ts:593-658` 的 `createRuntimeActionRouter({ execute })` 按 action 分派（新增可选第 4 参 `approvalContext?: { proposal: Proposal }`，见 §2.3 第 8 步）：

| action 判定 | 执行器 | 说明 |
| --- | --- | --- |
| `capability === 'fs.write'` | `rt.security.workspaceExecutor.execute(action, grant, auth)` | 现有本地写/删/移/备份/原子写不变（`workspace-executor.ts:408-490`） |
| `capability === 'fs.read'` 且 `toolName ∈ {read,ls,grep,find}` | 现有 canonicalPath 授权返回 | Utility 进程本地执行读/搜索，保持 P0 |
| `toolName === 'document.read'` | `connectorActionExecutor.executeConnectorRead` | 批准后复核路径身份/高危 auth，再 `executeDocumentRead` |
| `capability === 'process.exec'` | `rt.security.hostShell.run` | 现有 P0 shell 不变 |
| `capability === 'connector.invoke'` 且 `toolName === 'report.export'` | `connectorActionExecutor.executeApprovedExport({ proposal: approvalContext.proposal, auditMode:'engine-action', bindSavePath: mainBindSavePath })` | 需要 canonical approved proposal；`bindSavePath` 由 Main 注入，完成保存框/分类/二次确认/CAS/auth |
| `capability === 'connector.invoke'` 其他 | `connectorActionExecutor.executeConnectorAction`（写/高危）或 `executeConnectorRead`（读） | 根据 `approvalClass`/`toolName` 区分；读含 `knowledge.*` 与外部读 |
| `capability ∈ {'memory.read','memory.write'}` | 新 `executeMemoryToolAction`（`apps/desktop/electron/main/memory/tools.ts`，纯执行无 propose） | remember/search 走 allow；forget 走高危批准后删除 |
| 其他 | 抛错 → `action.failed`/`ACTION_EXECUTION_FAILED` | fail closed |

- `execute` 回调返回 `{ result?: unknown; failure?: {decision,code,message,ruleId} }`；router 在 `failure` 时写 `action.denied`（decision denied）或 `action.failed`（decision failed）并按 `status:'denied'|'failed'` 返回工具错误；`result` 路径按 `status:'executed'` 返回，`decision` 仍为策略 allow/approve。`executeApprovedExport` 的 `ConnectorExportResult` 若 `ok:false` 在 engine 模式由 `ipc.ts` 回调转为 `failure`（按错误码映射 ruleId/decision），不重复写 `action.*`；在 business 模式由 executor 按 `CONNECTOR_AUDIT_EVENTS` 写 `proposal.*`/`execution.blocked`/`connector.export.failed` 并直接返回 `{ok:false,error}`。
- `RuntimeActionRouterOptions.execute` 签名保持兼容（新增可选上下文），现有测试 harness 可不传上下文；`validateApproval` 对 `report.export` engine 二次确认需识别 `parentActionId`/`parentProposalId` 双绑（见 §2.2.4）。

### 2.5 移除模型工具 `propose` 旁路

最终状态（Phase 5 完成）必须满足：**任何模型工具都不存在绕过 `evaluatePolicy` 的 `propose` 分支**。

- `packages/agent-host/src/pi-runtime-tools.ts:89-162`：
  - `buildPiRuntimeTools` 的 options 改为 `{ tools; requestAction(request: RuntimeActionRequest): Promise<ActionExecutionResult>; executionHints?: RuntimeActionHints }`，删除 `propose` 与 `connectorRead` 参数/调用；
  - 每个工具 `execute` 统一执行 `requestAction({ requestId: toolCallId, toolCallId, toolName: def.name, args: params, ...(executionHints ? { executionHints } : {}) })`；结果用新增纯函数 `actionResultToToolResult(actionResult)` 转换：
    - `status === 'executed'` → 取 `actionResult.result` 作为工具结果（`toolExecutionResult` 会处理 `{ok:false,error}` 的 `isError` 与 images 剥离/保留）；
    - `status ∈ {'denied','failed'}` → `{ ok:false, error: actionResult.error ?? { code: actionResult.status === 'denied' ? 'ACTION_DENIED' : 'ACTION_FAILED', message: actionResult.decision.reason } }`，`toolExecutionResult` 置 `isError:true`；
    - `status === 'ask'|'allowed'` 不应到达 Runtime（router 同步等到执行/拒绝），若出现按 denied `ACTION_UNEXPECTED_STATUS` fail closed。
  - 原先 `def.handler` 分支（`:143-155`）不再作为模型工具执行路径（所有 `ExternalToolDefinition.host === 'main'` 已由 `tool-registry.ts:238-240` 强制；`buildPiRuntimeTools` 不得在 Utility 调 handler）。
- `packages/agent-host/src/tool-registry.ts:35-46,273-292`：`RegistryContext` 删除 `propose`/`connectorRead`（或保留字段但不再传给 `buildPiRuntimeTools`，最终移除）；`buildPiRuntimeTools` 只传 `requestAction`；`memory-tools.ts:25-32` 已走 `requestAction` 不变。
- `packages/agent-host/src/pi-sdk-runtime.ts:303-338`：删除 `proposeFromTool`/`connectorReadFromTool` 与 `propose`/`connectorRead` 装配；只保留 `requestActionFromTool`；`RuntimeActionRequest` 增加可选 `executionHints?: RuntimeActionHints`（定义在 `packages/agent-host/src/runtime-actions.ts`：`{ supportsImages?: boolean; imageLimits?: { maxWidth?: number; maxHeight?: number; maxBytes?: number; jpegQuality?: number } }`），仅由 `document.read` 执行器读取，不参与 `payload`、`payloadHash`、`ActionNormalizer` 或策略；`pi-runtime-tools.ts` 把当前 `ctx?.model` 推导的 capability/imageLimits 附加到 `executionHints`（与原 `connectorRead` 同值）；`pi-runtime-*` 的 `connectorRead` envelope 在 Phase 5 退役（Phase 1–4 可按需保留未迁移工具 fallback，见 §4.1）。
- `packages/agent-host/src/pi-runtime-supervisor.ts` / `tool-registry.ts` / `ipc.ts:889-909`：
  - 删除 `bindProposalRequests` 注册（及 `ipc.ts:2992,3118,5904,6158` 的 `bindProposalRequests` 调用）；`workflow.ts:693` 的 `slot.supervisor.onProposal` 改为不再接线（模型工具使用 `requestAction` envelope，经 `bindRuntimeActions` → `actionRouter`）；
  - supervisor 若仍收到 `proposal` envelope（旧 Runtime 或伪造），直接返回拒绝/抛错并写 `tool.local.unaccounted` 或 `proposal.denied` 元数据，不提交 Gate；Phase 5 可连同 `proposalEnvelope` 协议一起删除（保留 `gate`/broker 供业务确认直接调用）。
- `ipc.ts:818-833` 的 `memory_*` 特判分支删除；所有 `memory_*` 经 `actionRouter.route`（§2.9）与 `executeMemoryToolAction`。
- `workflow.ts:118-135` 的 `broker.route` 拒绝本地工具名逻辑保留为业务提案兜底（防止误用），但 P0b-A5 静态测试必须证明模型/工作流 tool step 不再调用它。

### 2.6 workflow tool step 收口

`apps/desktop/electron/main/workflow.ts:417-530` 的 `runTool` 不再直接调用 `executeDocumentRead`/`runMainKnowledgeSearch`/`tool.handler`/`broker.route(connectorWriteProposal(...))`：

- 新增 Main-only 调用回调：`WorkflowRunHooks` 增加 `routeAction?: (request: RuntimeActionRequest, owner: { taskId?: string; admission?: TaskAdmissionToken }) => Promise<ActionExecutionResult>`；`ipc.ts` 在 `runWorkflow` 调用点传入 `(request, owner) => actionRouter.route(request, sessionId, owner.admission)`（保持 owner/admission/origin 校验；workflow 内部请求以 `toolCallId = 'workflow:' + stepId + ':' + randomUUID()` 作为 requestId 的独立标识）。
- `runTool`（`workflow.ts:417-530`）对**所有** tool step（read 与写/外部）构造 `RuntimeActionRequest { requestId: randomUUID(), toolCallId, toolName, args }` 调用 `routeAction`；结果映射：`status === 'executed'` → `{ ok:true, data: result.result }`，`denied|failed` → `{ ok:false, error: result.error }`；保留原 `ok`/`data` 返回形状（`workflow.ts:529` 现有 `{ok:d.approved,data:d.result}` 兼容）。
- 这样 `document.read`/`knowledge.search`/外部工具在 workflow tool step 中同样经过 profile 声明校验、`ActionNormalizer`、`evaluatePolicy`、执行器与 `action.*` 审计；`workflow.approval`（`workflow.ts:875-885`）仍为业务确认，不属于 tool step。
- `workflow.ts:22-24` 的 `allTools` 不再作为执行派发依据（只保留工具 schema 来源或随重构删除）；`runTool`（`workflow.ts:428-429`）不再因 `allTools.get` 缺失直接返回 UNKNOWN_TOOL，而是统一交 router 按 profile 声明/描述符判定，避免 workflow 外部工具被旧的 connector-only 表误拒。
- `workflowRuntimeTools`（`workflow.ts:534-538`）仍只暴露 declared step tools + read；声明校验仍在 router 兜底。

### 2.7 `decideApproval` 去执行化与保留的业务确认

`ipc.ts:5420-5628` 的 `sparkii:decideApproval` 改为仅状态决策：

1. 取 `expectedTaskId = broker.ownerTaskId(id)`；按现有逻辑对 `pending` 选 `rt.approvalSubject`（仅用于 Gate RBAC 高危批准权限，`ipc.ts:5428-5436`，保留）；
2. `const out = await rt.gate.decide(id, subject, approved, note, expectedTaskId)`；
3. 若 `!decided || decided.privacyRedacted || decided.status ∉ {approved, denied}` → `broker.decide(out.id,{approved:false,status:'denied'})` 并返回 decided；
4. 若 `approved`：`broker.assertOwner(id)` 失败 → `broker.decide(out.id,{approved:false,status:'denied'})` 并返回带 `execution` 错误的当前 proposal；成功则 `broker.decide(out.id, { approved: true, status: out.status, ...(approvalScope ? { approvalScope } : {}) })`；
5. 若 `denied` → `broker.decide(out.id, { approved:false, status:'denied', ...(approvalScope?{approvalScope}:{}) })`；
6. 返回 `out`（或当前 canonical proposal）；**终态不再**弹保存对话框、不再 `updateApprovedPayload`、不再 `CapabilityGateway.issue/execute`、不再 `rt.executor.execute`、不再做合同导出 fence 校验。`broker.decide` 对业务提案把状态回报给 `broker.route` 调用方，真正执行由调用方在获批后调用共享执行器完成。

过渡期例外（仅 Phase 0–4，Phase 5 必删，见 §4.1）：`decideApproval` 对 `auditMode:'business-proposal'` 的 proposal 以及当前已进入 `P0B_UNIFIED_TOOLS` 的工具立即跳过执行；对尚未迁移的 legacy 模型 `propose`（`auditMode !== 'business-proposal'` 且不在灰度集合）保留现有执行分支，保证灰度期间旧通道仍可用与可回滚。该临时分支必须有单测锁定「business-proposal 与已迁移工具不会进入」，Phase 5 删除全部执行逻辑后 P0b-A6 断言占位生效。

**保留 `broker.route` 的业务人工确认例外清单（固定，且仅此四项）**：

| 保留路径 | 代码位置 | 契约 |
| --- | --- | --- |
| `workflow.approval` 业务人工步骤 | `workflow.ts:875-885`（`requestApproval`） | 继续 `broker.route(auditMode:'business-proposal')`；人工确认结果回 workflow loop；不触发模型工具执行，不写 `action.*`；`decideApproval` 仅 `gate.decide + broker.decide`。 |
| 渲染层 `requestExportReport` | `ipc.ts:4809-4844`；preload `apps/desktop/electron/preload/api-types.ts:911`、`api.ts:98`；调用方 `apps/desktop/src/App.tsx:880` | 保留 `broker.route(auditMode:'business-proposal')` 的 Gate 审批 UI；`broker.route` 返回 approved 后取 `rt.gate.get(d.proposalId)` 的 canonical approved proposal，显式调用 `connectorActionExecutor.executeApprovedExport({ proposal, auditMode:'business-proposal', bindSavePath: requestExportBindSavePath })` 完成保存框/路径分类/高危二次确认/覆盖预览/备份/原子写/CAS/lease/执行；成功后追加 `report_exported` workflow entry（`ipc.ts:4830-4836` 保留）并返回 `{ ok:true, approved:true }`；任何取消/拒绝/超时/硬拒绝/覆盖取消/备份失败/原子写失败/CAS 失败返回 `{ ok:false, approved:false, error:{ code, message } }`、写 `rt.errors` error-store、不写 `report_exported`；全程不写任何 `action.*`；二次确认用新建 `parentProposalId` 关联 Gate proposal（§2.2.4）。 |
| `ContractExportService` 合同导出 | `ipc.ts:6308-6344`；`contract-review/export-service.ts:592-623` | 保留 `broker.route(auditMode:'business-proposal')`；`startSessionTask` 的 grant 必须保持到执行完成（当前 `finally` revoke 移到审批+执行之后）；批准后由 `ContractExportService` 调用共享 `connectorActionExecutor.executeApprovedExport({ proposal, auditMode:'business-proposal', bindSavePath: contractBindSavePath })`；`contractBindSavePath` 先执行 `verifyContractExportWorkspaceTarget`（保留 `contractExportFence`、payload/path 篡改校验、工作区/output/contract-review 固定目录约束），再走 `actionNormalizer.authorizeTarget` 硬拒绝/高危判定/CAS；执行完成后 `ContractExportService` 再校验 stat、写 export-log；全程不写 `action.*`；失败写 `proposal.failed` + `connector.export.failed`（取消/拒绝写 `proposal.denied`/`proposal.expired` + `execution.blocked`）。 |
| tender 渲染层 `ConfirmModal` 等业务确认 | 渲染层现有业务确认（`apps/desktop/src`/tender surface），不经过 `broker.route` | 保持「用户主动操作 + 业务校验」语义，不冒充模型工具 capability 审批；不写 `action.*`。 |

**不是例外**：`workflow.ts:516-529` workflow tool step 改走 §2.6 统一引擎；`ipc.ts:889-909` Runtime `proposal` 通道、`workflow.ts:693` workflow runtime `onProposal`、`ipc.ts:829` memory propose 全部移除；`pi-runtime-tools.ts:157` 非 read propose 分支移除。P0b-A5 静态测试断言全仓 `broker.route`/`gate.submit` 调用点仅上述业务确认入口。

### 2.8 `report.export` 保存路径全流程

#### 2.8.1 模型工具路径（`auditMode: 'engine-action'`，`P0b-A1`）

1. 模型调用 `report.export`（参数只有 `title`/`content`/`sections`/`format`，没有 `path`）→ `RuntimeActionRequest` → router → normalizer 用 `deferredTarget` 生成 `{kind:'connector', value:'report.export', scope:'external'}`，不要求 `path`（已有测试 `action-normalizer.ts:141-149,366-368`、`apps/desktop/test/action-normalizer.test.ts:518-537`）；`action.payload` 为模型参数，`payloadHash` 为其 canonical hash；**忽略/覆盖**模型若额外传入的 `path`（保存路径只能来自 Main 保存对话框）。
2. 引擎按 `human_required` ask（`platform.human-required`）→ 用户批准（可选一次/本会话允许此工具）；engine 写 `action.ask` + `action.approved`（`auditMode:'engine-action'`，Gate 不写 `proposal.*`）。
3. Router 调 `connectorActionExecutor.executeApprovedExport({ proposal: approvedProposal, auditMode:'engine-action', bindSavePath: mainBindSavePath })`；`mainBindSavePath` 由 Main 注入并完成下列步骤：
   1. **保存对话框**：调用现有 `resolveExportPath`（`apps/desktop/electron/main/export-path.ts:6-20`，`ipc.ts:27` 导入；保持 `SPARKII_E2E_EXPORT_DIR` 测试钩子）；用户取消 → 返回 `{ok:false,error:{code:'EXPORT_PATH_CANCELED',...}}`；engine 路径记录 `action.denied`（ruleId `report.export.path-canceled`），不写文件、不写 `report_exported`。
   2. **路径分类/canonical 校验**：对真实路径调用 `actionNormalizer.authorizeTarget(rawPath, grant)`（`classifyPath`：canonical/reparse/hardlink/根/`.sparkii`/凭据段名/高危根/信任目录/workspace/input/scratch/external/high-risk），得到 `ResourceRef` + canonicalPath。
   3. **硬拒绝**：`scope === 'critical' || hardDenyReason || trustAnchor`（`.sparkii`、根/工作区根/父目录、reparse/junction、硬链接别名、灾难目标）→ 返回 `{ok:false,error:{code:'TARGET_DENIED',...}}`；engine 记录 `action.denied`（ruleId `report.export.target-denied`），不写。
   4. **旧文件摘要/预览**（若 `probe` 显示目标已存在且是文件）：用共享摘要逻辑生成旧文件大小、sha256、文本前 20 行预览（与 `buildApprovalPreview` 对 `fs.write` 的 `apps/desktop/electron/main/security/approval-preview.ts:22-49` 同口径；敏感凭据不输出前 20 行）；返回预览供确认卡/高危模态展示。
   5. **二次确认**（高危或覆盖已有文件）：
      - 命中 `scope === 'high-risk'` 或 `highRiskReason`（含 `<dataDir>`、`C:/Windows`、`%LOCALAPPDATA%/SparkiiDesktop`、凭据/shell 配置等，`classifyPath` 结果）→ **不静默写入**；engine 以同一 `action.id` 发起新的高危确认（新建 pending Gate proposal，`parentActionId = action.id`、`parentProposalId = 原 proposal.id`、`payload = boundPayload`、`risk:'high-risk'`、`capability:'connector.invoke'`、`resourceKind:'path'`、`memoryEligible:null`、`highRiskCategory`、`timeoutMs` 继承；UI 走 `HighRiskApprovalDialog` 红色警示+两次点击，无「本会话允许」「信任此目录」；预览含目标路径+旧文件摘要）；`bindSavePath` 通过 router 的确认回调写 `action.ask`（ruleId `platform.high-risk-confirm`）并在通过后写 `action.approved`（或拒绝/超时写 `action.denied`）；用户取消/拒绝/超时 → 返回 `{ok:false,error:{code:'EXPORT_HIGH_RISK_DENIED',...}}`，engine 写 `action.denied`，不写文件。
      - 目标已存在但非高危 → 展示普通覆盖确认（`ApprovalCard` 与旧文件摘要/预览；engine 同 actionId 追加 `action.ask` ruleId `report.export.overwrite-confirm` / `action.approved`；用户取消返回 `{ok:false,error:{code:'EXPORT_OVERWRITE_CANCELLED',...}}` 并写 `action.denied`）；目标不存在则跳过。
      - 上述确认均由 Main 创建新的 pending Gate proposal，不覆盖原 approved proposal；`validateApproval` 双绑 `parentActionId`/`parentProposalId`（§2.2.4）。
   6. **CAS 绑定 canonical path**：构造 `boundPayload = { ...action.payload, path: canonicalPath }`；对获批的 canonical proposal（无二次确认时为原 proposal；有二次确认时为新建的二确认 proposal）调用 `gate.updateApprovedPayload(canonicalProposal, boundPayload)`（`packages/approval/src/gate.ts:103-119`）；返回 `undefined`（对象已替换/隐私脱敏/哈希失效）→ 返回 `{ok:false,error:{code:'APPROVAL_INVALIDATED',...}}`，engine 写 `action.denied`（ruleId `approval.invalidated`），不写文件。
   7. 构造 `approvedAction = { ...action, payload: boundPayload, payloadHash: hashPayload(boundPayload), resources: [...action.resources, pathResource], risk: highRisk ? 'high-risk' : 'write' }`（或保留原 action.id），并由 Main 构造新 `ExecutionAuthorization { approvedHighRisk: highRisk, actionId: approvedAction.id, approvedPayloadHash: approvedAction.payloadHash }`；返回 `{ok:true, canonicalPath, approvedAction, authorization}`。
4. `executeApprovedExport` 收到绑定结果后：
   1. 校验 `grant` 未过期/owner/`approvedAction` 与 proposal/CAS 结果一致；`capabilityGateway.issue(approvedAction, grant)`（`capability-gateway.ts:50-84`；`approvedAction.externalEffect==='connector'` 由描述符保证）→ `capabilityGateway.execute`（`:120-135`）内执行；
   2. 执行前再次通过 `pathProbe.inspect(canonicalPath)` 与父目录复核 identity/parent/reparse/hardlink/`.sparkii`；若目标在对话框后变化/被替换 → failure `TARGET_DENIED`（engine 写 `action.failed` 或 `action.denied`，见 §5.1），不写；
   3. 若目标已存在：调 `backupExistingFile({ dataDir, sessionId, actionId, canonicalPath })`（`workspace-backup.ts:29-51`），失败抛 `BACKUP_FAILED`，原文件字节不变；
   4. 生成 Buffer：`reportConnector` 只生成 buffer，不再写盘；新增 `renderReportOutput(args): Promise<Buffer>`（从 `packages/connectors/src/report/index.ts:62-75` 拆出，`content` base64 优先、否则 `buildReportDocx`）；`reportConnector` 的 `handler` 改为返回 `{ ok:false, error:{ code:'CONNECTOR_HANDLER_RETIRED', message:'report.export must execute via connector-action-executor' } }`（防误用），并保留工具 schema 声明（`:79-106`）；`packages/connectors/test/report.test.ts` 的直写用例改为 `renderReportOutput` 单测；
   5. 用共享 `atomic-file.ts` 新增的 `atomicWriteBytes(target, buffer, opts)`（与 `atomicWriteText` 同临时文件 `.<basename>.sparkii-<uuid>.tmp` → write → fsync → rename，失败清理临时文件、原文件不变；`atomic-file.ts:20-71` 泛化）同目录原子替换；写失败清理临时文件、返回 `IO_FAILED`/`ATOMIC_WRITE_FAILED`、原文件不变；
   6. 成功返回 `{ ok:true }`；engine 路径不再追加 `action.approved`/`action.executed`（初始已写 `action.approved`）；返回结果中包含 `{ path: canonicalPath, backupPath? }`（由 `ipc.ts:/router` 包装成 `ActionExecutionResult.result`）。
5. 失败审计（engine 路径，由 router/executor 统一写，不写 `connector.export.failed`）：取消/拒绝/硬拒绝/覆盖取消/高危拒绝/CAS 失效 → `action.denied`；备份/原子写/目标变化/IO 失败 → `action.failed`；事件带 actionId、ruleId、payloadHash、scope、risk、session/task，不含文件正文/base64；成功不产生 `connector.export.failed`，provenance 仅既有 `gateway.lease-issued`/`connector.*` 元数据。

#### 2.8.2 渲染层业务路径（`auditMode: 'business-proposal'`，`P0b-A7/A8`）

- `sparkii:requestExportReport`（`ipc.ts:4809-4844`）保留 `broker.route(auditMode:'business-proposal')` 的 Gate 业务确认 UI；`broker.route` 在 `decideApproval` 只做 `gate.decide+broker.decide` 后返回；handler 取 `rt.gate.get(d.proposalId)` 的 canonical approved proposal，显式以 `auditMode:'business-proposal'` 调用 `connectorActionExecutor.executeApprovedExport({ proposal, auditMode:'business-proposal', bindSavePath: requestExportBindSavePath })`；`requestExportBindSavePath` 执行保存对话框、`authorizeTarget` 分类、硬拒绝、高危/覆盖二次确认（新建 `parentProposalId` 关联 Gate proposal 走 `HighRiskApprovalDialog`/`ApprovalCard`）、CAS `updateApprovedPayload`，在 Main 内构造 `ExecutionAuthorization`；所有等待（保存框、二次确认、备份、原子写）都包含在 `requestExportReport` 返回的 promise 内。
- 成功：executor 按 `CONNECTOR_AUDIT_EVENTS['business-proposal']` 写 `proposal.executed` + `connector.*` provenance（Gate 的 `proposal.created/approved` 已按 `isBusinessAuditedProposal` 写元数据，`gate.ts:63-69,82-88`）；handler 追加 `report_exported` workflow entry（`ipc.ts:4830-4836` 保留）→ 返回 `{ ok:true, approved:true }`。**全程不写任何 `action.*`**。
- 失败：保存框取消（`EXPORT_PATH_CANCELED`）、高危拒绝（`EXPORT_HIGH_RISK_DENIED`）、覆盖取消（`EXPORT_OVERWRITE_CANCELLED`）、硬拒绝（`TARGET_DENIED`）、超时（`proposal.expired`）→ executor/handler 写 `proposal.denied`/`proposal.expired` + `execution.blocked`，写 `rt.errors` error-store，返回 `{ ok:false, approved:false, error:{ code, message } }`，不写 `report_exported`；备份失败（`BACKUP_FAILED`）、原子写失败（`ATOMIC_WRITE_FAILED`/`IO_FAILED`）、CAS 失效（`APPROVAL_INVALIDATED`）→ `proposal.failed` + `connector.export.failed`，写 `rt.errors`，返回同样错误形状，不写 `report_exported`。
- 类型更新：`apps/desktop/electron/preload/api-types.ts:911`、`apps/desktop/electron/preload/api.ts:98` 的 `requestExportReport` 返回类型改为 `Promise<{ ok:boolean; approved:boolean; error?: { code:string; message:string } }>`；`apps/desktop/src/App.tsx:880` 在 `res.ok === false` 时展示 `res.error.message`（可复用现有 toast/error 通道），不把它当成功。
- 合同导出：`ContractExportService` 同 `business-proposal` 路径，但 `contractBindSavePath` 不弹保存对话框（payload 已由 Main 固定到 `output/contract-review/`；`verifyContractExportWorkspaceTarget` 保留 fence 与路径篡改校验），仍需高危/覆盖二次确认与备份/原子写；成功/失败审计符合 `CONNECTOR_AUDIT_EVENTS['business-proposal']` 且无 `action.*`；`export-service.ts:658` 的 workspace changed 检查保留在执行前。

### 2.9 记忆工具（`memory_remember` / `memory_search` / `memory_forget`）

- `packages/agent-host/src/memory-tools.ts:10-103` 已通过 `requestAction` 发请求；P0b 只改 Main 侧：
  - `apps/desktop/electron/main/ipc.ts:818-833` 的 `memory_*` 特判删除；请求进入 `actionRouter.route`；
  - `action-normalizer.ts` 的 `PLATFORM_CONNECTOR_DESCRIPTORS` 提供 `memory_search/memory_remember/memory_forget` 描述符（§2.2.2）；`profile.tools` 声明校验的 declared 集合在 `memoryEnabledFor(profileId) && rt.memory?.getSettings().enabled === true` 时并入 `['memory_remember','memory_search','memory_forget']`（`ipc.ts:1985,2003`、`saddle.ts:7,20` 同源），否则这三个工具按未声明/不可用拒绝；
  - `memory_remember` / `memory_search`：策略 allow `platform.trusted-memory`（0 ask、不写 `action.allowed`）；执行器调用 `executeMemoryToolAction`（见下）写记忆/检索，保留 `memory.remember` / `memory.search` provenance（`memory/tools.ts:59-74,114-122`，query 仅存 length+sha256，`memory/tools.ts:31-33`）；`memory_remember` 总开关关闭/agent 校验失败仍返回 `MEMORY_DISABLED`/错误，不绕过。
  - `memory_forget`：策略 `risk:'high-risk'` → `platform.high-risk-confirm`（`HighRiskApprovalDialog` 红色警示+两次点击，无「本会话允许」「信任此目录」）；`requestApproval` 在 Main 用 `rt.memory.store.search(query,{limit:5,includeHistory:true})` 生成命中行预览（与当前 `memory/tools.ts:78-82` 同口径）和 summary `删除 N 条记忆`；批准后 router 调 `executeMemoryToolAction` 重新查询命中集合并逐条 `assertOwner()` 后 `service.deleteMemory(hit.id)`（删除按钮路径的 owner/任务校验保留），不再调用 `propose`；拒绝/超时/审计失败不删除；`action.ask`/`action.approved`/`action.denied`/`action.failed` 只由引擎写；`memory.forget` provenance 保留（仅 removed 数/query hash，`memory/tools.ts:100-110`）。
- `memory/tools.ts` 重构：删除 `MemoryToolDeps.propose`/`proposalOf`（`:12-20`）；导出 `executeMemoryToolAction(request, deps)`（纯执行，入参仍为 `RuntimeActionRequest` + `{service, audit, actor, sessionId, profileId, workspacePath, workspaceKind, assertOwner}`，不读 Gate）；`handleMemoryToolAction` 仅作为薄包装（或删除旧导出、更新 `memory-tools.test.ts`/`memory-round7-regression.test.ts`/`memory-r8-regression.test.ts`/`ipc.test.ts` 中 propose 夹具为 engine harness）。`MemoryService` 内部自动提炼/整合走平台内部槽位，不属于模型工具 action，不变。

### 2.10 `requireApproval` 取舍与 `approval.yaml` 精简

- **采用方案甲**：`requireApproval` 定义为「在平台默认 allow 之上追加 ask」的 profile 收紧项；基础规则（含 `human_required` 直接 ask）先执行，`requireApproval` 只叠加在基础 allow 之后。当前 `policy.ts:198-209` 已按方案甲实现；P0b 保持该语义，不采用方案乙（不删除字段），理由是 owner 保留按 profile 收紧能力；同时必须避免把与 `human_required` 重复的死项写回配置。
- 当前 main 上 6 个 profile 的 `security/approval.yaml` 已经全部是 `requireApproval: []` + `timeoutMs: 300000`（tender-radar/contract-review/procurement-review 的 8/1/1 个重复项已在当前基线清空），`packages/config/src/schema.ts:57-65` 已经只解析/返回 `requireApproval` 与 `timeoutMs`；P0b 保持配置数值不变，删除/退役字段 `autoApprove`、`highRiskDoubleConfirm`、`defaultPermissionMode`、`allowedPermissionModes`、`workspaceBoundary`、`mode` 继续在读取时忽略（`profile-policy.ts:29-45` 只读两项）；`apps/desktop/agents/bid-writing/security/approval.yaml:1-11` 的注释重写为不再提「P0b will wire report.export」，改为当前统一引擎/高危/信任域口径。
- 消歧义取值：
  - `requireApproval` 条目只允许 `CapabilityKind` 或已声明工具名（`profile-policy.ts:14-27` 保持校验）；
  - 新增 memory 工具描述符使 profile 可声明 `memory_forget`/`memory_read` 等，但生产 profile 保持 `[]`；
  - `timeoutMs` 默认 300000，非法值（非有限/≤0）报 `ProfilePolicyError`（`profile-policy.ts:29-33`）；
  - 可红断言：临时 profile `requireApproval:['read']` 时工作区内 `read` 从 allow 升级 ask `profile.require-approval`（`memoryEligible:null`），删除条目后恢复 allow；`externalToolDescriptors` 的非 read 仍默认 `human_required` ask；生产 profile `requireApproval` 全为 `[]` 且行为不变。

### 2.11 未在 profile 声明的工具拒绝

- `RuntimeActionRouter.route` 第 0 步（§2.3）在 normalize 前执行 declared 校验：新增 option `declaredToolsOf(profileId: string): ReadonlySet<string>`，由 `ipc.ts` 从 `rt.agentOf(profileId).tools` 构建（统一小写集合），并仅当 `memoryEnabledFor(profileId) && rt.memory?.getSettings().enabled === true` 时加入 `memory_remember/memory_search/memory_forget`；对 workflow profile 使用 `workflowRuntimeTools` 后的 profile tools 同样来自 `agentOf(profileId).tools`（`workflow.ts:534-538`；若 workflow 仅暴露子集，router 仍以 profile 声明全集 + step 校验为准，step 越界在 runWorkflow 装配/saddle 已不存在，伪造请求仍被 profile 全集拦）。
- 未声明时返回结构化拒绝：`{ status:'denied', decision:{ decision:'deny', ruleId:'profile.tool-not-declared', reason:'工具未在当前 Profile 的 tools 中声明' }, error:{ code:'TOOL_NOT_DECLARED', message: ... } }`；写一条 `action.denied` 元数据审计（无 action 时构造最小审计事件：`resource: request.toolName`, `sessionId`, `taskId`, `ruleId:'profile.tool-not-declared'`, `decision:'denied'`, `capability:'unknown'`, `scope:'system'`，不写正文）；不触发 probe/执行。
- `handleConnectorRead`（`ipc.ts:2593-2600`）旧的外部读 profile 检查保留为 defense-in-depth（Phase 5 可保留或随 `connectorRead` 桥退役；以 router 校验为唯一权威）；`executeConnectorAction`/`executeConnectorRead` 也可再断言 declared（同源集合）但不重新决策。
- 可红断言：`contract-review` 伪造 `write` 或 `tender.status`、`knowledge-qa` 伪造 `report.export`、`general` memory 禁用时伪造 `memory_forget` → `TOOL_NOT_DECLARED` deny，无文件写入/无外部调用，审计有 `profile.tool-not-declared`。

## 3. 各 profile 纳入细则

### 3.1 tender-radar（16 工具）

| 工具 | 声明（`tender-radar/tools.ts` 行） | P0b capability / 资源 / 策略 | 执行器与保留守卫 |
| --- | --- | --- | --- |
| `tender.search` | `:16-33` read | connector.invoke / 固定 connector 资源 external / auto read → allow `platform.connector-read`（0 ask） | `executeConnectorRead` → `externalServices.invokeTool`；保留 role/team 校验与 `sessionPromptGuard` 前后检查；0 `action.allowed` |
| `tender.get` | `:35-40` read | connector.invoke / `connector-target:targetTenderId` external / auto read → allow（0 ask） | 同上；`teamTarget`/角色校验、privacy=team 保留 |
| `analysis.get` | `:42-47` read | 同上 | 同上；analysis/target 绑定校验保留 |
| `news.list` | `:49-54` read | 固定 connector 资源 external / auto read → allow（0 ask） | 同上 |
| `sources.health` | `:56-61` read | 同上 | 同上 |
| `knowledge.search` | `:16-33`（tools.yaml 列 `knowledge.search`，走同名平台描述符） | connector.invoke / 固定 connector 资源 external / auto read → allow（0 ask） | `executeConnectorRead` → `runMainKnowledgeSearch`（保留知识后端/会话选择/provenance），不经过 tender 远端服务 |
| `personal.notes.get` | `:118-128` local read | connector.invoke / `connector-target:targetTenderId` scope `plugin` / auto read → allow（0 ask） | `executeConnectorRead` → `localExecutor`（`tender-radar-local-tools.ts:50-56`）；保留 session principal 与 `privacy.personalContextAllowed`、联系人脱敏 |
| `radar.view.get` | `:184-192` local read | connector.invoke / 固定 connector 资源 scope `plugin` / auto read → allow（0 ask） | `localExecutor`（`:37-43`）用 Main 侧快照与 privacy 过滤；`sessionPromptGuard` 保留 |
| `tender.generate_analysis` | `:63-81` high-risk | connector.invoke / connector-target external / human_required + risk high-risk → **高危二次确认** `platform.high-risk-confirm`（risk high-risk，memoryEligible:null） | 批准后 `executeConnectorAction`：privacy guard → `validateProposalTarget`（analysis target/version 校验保留）→ lease → `invokeTool`（远端分析请求，`external-service-registration.ts:396-...` 的 analysis 绑定校验保留）；`HighRiskApprovalDialog` 显示 `approval` 文案 |
| `tender.status` | `:83-95` write | connector.invoke / connector-target external / human_required write → ask `platform.human-required`, memoryEligible session-tool | 卡片：拒绝/允许一次/本会话允许此工具（无「信任此目录」）；批准后 target 复核 → lease → `invokeTool`；成功仅 `action.ask`+`action.approved`（+ `connector.*`/`target.*` provenance） |
| `tender.claim` | `:97-102` write | 同上 | 同上；保留 claim 冲突/权限错误 |
| `tender.feedback` | `:104-116` write | 同上 | 同上；保留 analysis 版本/绑定校验 |
| `personal.notes.save` | `:130-145` local write | connector.invoke / connector-target scope `plugin` / human_required write → ask `platform.human-required`, memoryEligible session-tool；**无「信任此目录」** | `executeConnectorAction` → `localExecutor`（`:58-79`）；保留 principal、`privacy.personalContextAllowed`、`containsContactData` 拒绝；**审计 `scope:'plugin'`**、无 `trust-dir.added`；成功只 `action.ask`+`action.approved` |
| `personal.manual.update` | `:147-167` local write | 同上 | `localExecutor`（`:95-118`）；保留 `privacy.privateModelAllowed`、字段校验/联系人拒绝 |
| `personal.followup` | `:169-182` local write | 同上 | `localExecutor`（`:81-93`）；保留 privateModelAllowed/本地机会存在校验 |
| `bid.create_project` | `:194-200` write + contextHandoff | connector.invoke / connector-target external / human_required write → ask `platform.human-required`, memoryEligible session-tool | 批准后 `executeConnectorAction` → `invokeTool` 走 `contextHandoff`（`external-service.ts:1467-1503`），调用同一 `bidImporter` 命令（保留 `resolveImportTarget` 单次校验、附件导入、`context.opened|blocked` 审计、回滚与复用项目），不用旧 propose 创建第二份会话；结果 `{sessionId, workspacePath, projectId, ...}` 不回退 |

- 读工具 0 ask 基线：`tender.search/get/analysis.get/news.list/sources.health/knowledge.search/personal.notes.get/radar.view.get` 经 `platform.connector-read` allow；不写 `action.allowed`，保留外部服务 provenance（`target.allowed`/`tool.completed` 等）与 `sessionPromptGuard`。`sessionPromptGuard` 在 `executeConnectorRead`/`executeConnectorAction` 前后都执行（原 `handleConnectorRead:2601-2610` 与 `guardApprovedExternalTarget` 的语义保留）；`approvalSubject` 仍按 profile/tool 解析 tender 角色用于 Gate RBAC（`external-service-registration.ts:686-704`）。
- 隐私隔离/主体校验保留：`registerTenderRadarExternalService`（`external-service-registration.ts:682-720`）注册的 `sessionPromptGuard`、`sessionIsolation`、localExecutor、remoteExecutor、`targetArgument:'targetTenderId'` 不变；`validateProposalTarget`（`external-service.ts:1292-1300`）在批准后复核 target（remote 写）；`teamTarget`（`:1255-1290`）校验 role 与 `privacy==='team'`；local `principal`（`tender-radar-local-tools.ts:19-21`）要求注册 session；所有原业务校验保留在 executor/执行器内，不作为引擎替代。
- 会话记忆：`tender.status` 等同一 target 在「本会话允许此工具」后第二次同工具同 target 0 ask；换 target 或换工具再问；`tender.generate_analysis` 高危不提供会话记忆；`personal.*` 同 target 可会话记忆，无 trust-dir，trust-dir choice 对 plugin/connector 工具由 router 拒绝 `INVALID_APPROVAL_SCOPE`。

### 3.2 bid-writing

- 本地 `read/ls/write/edit/delete/move` 保持 P0 路径：工作区/信任目录 CRUD allow、外部写一次确认（`platform.external-write`）/信任目录、高危凭据/系统目标高危二次确认；binding 到 router/workspace-executor 不变（`apps/desktop/electron/main/security/runtime-action-router.ts`、`workspace-executor.ts:408-490`）。
- `report.export` 由 §2.8 模型路径接管：初始 ask 由 engine 决定，保存对话框路径经 `authorizeTarget` 分类/高危二次确认/CAS/预览/备份/原子写；不再有 `workspaceBoundary` 对 report.export 失效的假声明（`workspaceBoundary` 已在 P0 退役；重写 `apps/desktop/agents/bid-writing/security/approval.yaml:1-11` 注释，删除旧 `report.export` 在区内 workspace.crud/区外拒绝的失实描述，改为「report.export 走统一引擎，保存路径由 Main 分类/高危确认/备份/原子写」）。
- `document.read`：改由 `PLATFORM_CONNECTOR_DESCRIPTORS` + `executeConnectorRead` 统一引擎：workspace/input/scratch、信任目录、外部普通文档读按 P0 规则 allow（外部读 0 ask），高危凭据/`<dataDir>`/系统路径触发高危二次确认，硬拒绝/别名/reparse 拒绝；不再被 P0 `authorizeDocumentReadPaths` 的 `HIGH_RISK_DENIED/SCOPE_DENIED` 过渡拒绝。
- `knowledge.search`：`knowledge.search` descriptor connector.invoke auto read allow `platform.connector-read`（0 ask），保留 `runMainKnowledgeSearch` / grounding / tool.read 审计；不再走 Runtime `connectorRead` envelope。
- 验收：区内 CRUD 0 ask 基线保留；`report.export` 走 engine/export executor；无模型工具直接写任意路径。

### 3.3 contract-review / procurement-review

- `read`：P0 本地 router 不变；外部读 allow（不再白弹后本地拒绝）。
- `document.read` / `knowledge.search`：同 §3.2 接入统一引擎 allow/execute；合同/采购文档读取保留原 `executeDocumentRead` 解析行为与 `tool.read` provenance；P0 `document-access.test.ts` 的 `HIGH_RISK_DENIED`/`SCOPE_DENIED` 断言改写为统一引擎断言（高危 ask/approve 后可读、硬拒绝拒绝）。
- `report.export` 模型调用：§2.8.1 engine 路径。渲染层合同导出：§2.7/§2.8.2 ContractExportService business-proposal + 共享 executor + `contractExportFence`/`verifyContractExportWorkspaceTarget`；合同导出固定在当前会话工作区 `output/contract-review/`，路径仍只来自 Main（renderer 只传 `{sessionId,reviewId,kind,fileName}`，`contract-review/export-ipc.ts:1-10`），审批/执行错误码与 `export-log.json` 记录保持现有语义并改走共享 executor（`export-service.ts:624-700` 校验落盘/写日志逻辑保留）。
- procurement-review 无本地写工具、无独立导出逻辑，复用 contract-review 的 `report.export`/document/knowledge 路径；不新增 procurement 特有豁免。

### 3.4 knowledge-qa（`knowledge.search` / `knowledge.fetch_document`）

- 两个工具都是 `knowledgeConnector` 的 `sideEffect:'read', host:'main'`（`packages/connectors/src/knowledge/index.ts:70-111`）；新增描述符（§2.2.2）走 `connector.invoke` auto read allow `platform.connector-read`（0 ask）；经 `executeConnectorRead` 复用现有 Main 知识逻辑（`runMainKnowledgeSearch`、`cacheRagFile`）。
- `knowledge.fetch_document` 的 `rag-cache` 写入：调用 `fetchAndCacheDocument` 写 `<dataDir>/rag-cache`（`ipc.ts:2563-2570`、`rag-open.ts:20-28`），是平台内部受信写：不生成 path 资源、不过 `classifyPath`、不因 `<dataDir>` 高危根触发 `platform.high-risk-confirm`、不产生 `action.ask`；缓存路径段名清洗（`rag-open.ts:31-35`）保留，禁止越出 `rag-cache`；显式 `platform.trusted-memory`/`platform.connector-read` 零审计 allow，失败返回 `CONNECTOR_IO` 等既有错误形状并写 `action.failed`（engine 失败路径）与 `tool.read.failed`（既有 `ipc.ts:2429-2430` 语义保留）。
- `knowledge.search` 保留既有 `tool.read` provenance（`ipc.ts:2774-2780`）、默认数据集持久化（`persistDefaultDataset`）、grounding/empty search 拒绝逻辑；`sessionPromptGuard` 不属于 knowledge 既有语义（不新增误拦），保持原行为。
- 无用户可写文件工具；`profile.tools` 未声明的其他工具由 §2.11 拒绝。

### 3.5 memory 与跨 profile 约束

- 见 §2.9；`memory_*` 仅在 profile `manifest.memory?.enabled !== false` 且 `rt.memory.getSettings().enabled===true` 时出现在 saddle/declared 集合（`saddle.ts:7,20`、`ipc.ts:1985,2003`），否则未声明拒绝；`memory_forget` 高危二次确认、不删直到批准；`memory_remember`/`memory_search` allow 0 ask；`memory.*` provenance 保留、无 query 正文（`memory/tools.ts:31-33`）；`memory_forget` 删除后 owner/admission 再校验保留（R8 回归语义，`memory-tools.test.ts:77-97`）。

### 3.6 未声明工具与通用 profile 影响

- 通用智能体（general）：本地路径/shell P0 行为不变；新增 capability `memory.*` 只影响 `memory_*` 路由；`profile.tools` 校验补上 `write` 伪造到 contract-review 等跨 profile 越权洞；`workflow` tool step 对 general 无变化（若 general 配置 workflow tool step 同样走统一引擎）。
- profile 差异不写进业务 handler：任何未来外接工具只要 `ExternalToolDefinition` 声明 `sideEffect`/`local`/`resourceArgs`，自动获得 `connector.invoke` 描述符、auto-read allow 或 human_required ask、高危确认与统一审计；新增本地 agent-data 类型工具只需 `local:true` 自动得到 `plugin` scope 与会话记忆（无 trust-dir）。

## 4. 迁移顺序与切分

### 4.1 阶段划分、灰度与回滚

为保证「去旧 propose 前可回滚/灰度」，新增 Main-only 临时灰度文件 `apps/desktop/electron/main/security/p0b-rollout.ts`，导出 `P0B_UNIFIED_TOOLS: ReadonlySet<string>`，由 Main 在 `buildAgentSaddle`/`buildProfileSaddle`（`apps/desktop/electron/main/saddle.ts:9-55`）注入 saddle 的 Main-only 字段 `unifiedTools?: string[]`（序列化到 Runtime 的工具选择，仅控制工具走 `requestAction` 还是旧通道，不是权限策略；权限仍在 Main）。`SessionSaddle`（`packages/agent-host/src/types.ts:6`）增加可选 `unifiedTools?: string[]`；`resolveToolDefinitions` 对 `unifiedTools`（或后续全量）内的外部/连接器工具构造 `requestAction` 版 `buildPiRuntimeTools`，未列入的工具在 Phase 1–4 仍使用旧 `propose`/`connectorRead` 路径。灰度期间**不**因 requestAction 失败而静默回退旧 propose（避免异常时绕过 `evaluatePolicy`）；回滚 = 从 `P0B_UNIFIED_TOOLS` 移除对应工具并重新构建/部署，旧通道仍在。Phase 5 删除灰度文件与旧通道后，回滚为 git revert 对应移除提交/回滚发布。

| 阶段 / 可拆 PR | 范围与文件 | 切换的 `P0B_UNIFIED_TOOLS` | 退出/验证 |
| --- | --- | --- | --- |
| **P0b-0 引擎与契约落地**（保持旧通道默认关闭） | `types.ts` 增 `memory.read`/`memory.write`；`policy.ts` 增 connector-read/trusted-memory 规则与 `platformReadyFor`；`action-normalizer.ts` 增 `pathListArgs`/`fixedResources`/`resourceScope`/`PLATFORM_CONNECTOR_DESCRIPTORS`、`externalToolDescriptors` 统一 connector.invoke + `resourceArgs`、`authorizeTarget`；`external-tools.ts`/`tender-radar/tools.ts` 声明 `resourceArgs`；新增 `connector-action-executor.ts`（含 `executeApprovedExport`/`executeConnectorAction`/`executeConnectorRead`、`verifyDocumentReadTargets` 改写 `document-access.ts`、`renderReportOutput` 拆出/`report/index.ts` handler 退役、`atomicWriteBytes`）；router 第 0 步 declared 校验 + failure 返回；`ipc.ts` execute 分派（含 approvalContext）；`workflow.ts` runTool 路由钩子；`p0b-rollout.ts` + saddle `unifiedTools`；`ipc.ts` `decideApproval` 停止对 `auditMode:'business-proposal'` 与已列入 `P0B_UNIFIED_TOOLS` 的 proposal 执行，对未迁移 legacy propose 保留临时分支至 Phase 5（同步把 business path 调用方改成获批后调 executor：`requestExportReport`、ContractExportService；注意这两项可单独拆 PR 但必须在 Pi 路径切换前完成） | 空集合（`P0B_UNIFIED_TOOLS = new Set()`） | 单元/契约测试全绿：`action-contract.test.ts`、`security-policy.test.ts`、`action-normalizer.test.ts`、`connector-action-executor.test.ts`、`runtime-action-router` 新旧回归；未切换工具保持旧行为；`decideApproval` business/已迁移不执行测试通过 |
| **P0b-1 tender-radar 读写** | 顺序：先只切 8 个读工具（`tender.search,tender.get,analysis.get,news.list,sources.health,knowledge.search,personal.notes.get,radar.view.get`）验证 0 ask + `sessionPromptGuard`/principal/target 保留；再切 8 个写/高危（`tender.generate_analysis,tender.status,tender.claim,tender.feedback,personal.notes.save,personal.manual.update,personal.followup,bid.create_project`） | 先读后写，逐个工具加入 `P0B_UNIFIED_TOOLS` | `tender-radar-approval-p0b.test.ts` P0b-A4 全绿；可在任一步移除工具集合回滚旧 propose；读阶段验证隐私/主体不回退，写阶段验证高危/本会话/个人数据审计 |
| **P0b-2 report/contract/procurement/bid-writing** | 启用 `report.export`（模型路径 + `requestExportReport` + ContractExportService business path），再启用 bid-writing/contract-review/procurement-review 的 `document.read`/`knowledge.search` 与外部读 `read` 的 engine 路径（`read` 已在 P0 router，无需切换）；更新 `bid-writing/security/approval.yaml` 注释 | 加入 `report.export`；`document.read`/`knowledge.search`/`knowledge.fetch_document` 按阶段 2 末或 3 初 | `approval-p0b-export.test.ts`/`approval-p0b-business-export.test.ts`、`action-normalizer.test.ts`、`contract-export-approval.test.ts`、`ipc.test.ts` 更新全绿；保存路径高危/覆盖/CAS/备份/原子写/错误返回全覆盖 |
| **P0b-3 knowledge-qa 与文档/知识工具** | `knowledge.search`、`knowledge.fetch_document`、`document.read` 全部走 engine/connector-executor；验证 `rag-cache` allow 0 ask 与 knowledge 问答/文档解析不回归 | 加入 `document.read`、`knowledge.search`、`knowledge.fetch_document` | `knowledge-qa-approval-p0b.test.ts`、`document-read-unified.test.ts`、`knowledge` 相关既有测试全绿 |
| **P0b-4 workflow tool step 与记忆** | workflow tool step `runTool` 全量走 `routeAction`（无旧 propose 依赖）；`memory_*` 去特判、去 propose，走 engine + `executeMemoryToolAction` | `memory_search`/`memory_remember`/`memory_forget`（或随 P0b-0/1 先启用；不晚于 P0b-4） | `workflow-tool-step-p0b.test.ts`、`memory-unified-approval.test.ts`、`memory-tools.test.ts` 更新全绿；memory 关闭/未声明拒绝 |
| **P0b-5 去旧 propose 与清理** | 删除 `p0b-rollout.ts`、`unifiedTools` 字段与旧 `propose`/`connectorRead` 参数、`proposeFromTool`/`connectorReadFromTool`、`bindProposalRequests`/`onProposal`/memory propose 分支、Runtime `proposal` envelope 接线（保留 broker/Gate 仅给业务确认）；同时删除 `decideApproval` 的 legacy 临时执行分支（§2.7），只保留 `gate.decide + broker.decide`；若仍有 `connectorRead` 传输残留删除；保持 `workflow.approval`、`requestExportReport`、`ContractExportService` 三个 broker 业务调用；确认 6 个 `approval.yaml` 仅 `requireApproval:[]` + `timeoutMs` 且 bid-writing 注释更新；同步删除已退役的 P0 过渡 `document-access.ts` 旧语义/旧测试（仅保留 `verifyDocumentReadTargets`） | `P0B_UNIFIED_TOOLS` 删除 | P0b-A2/A5/A6/A7/A8/A13 静态/行为断言全绿；全量 `pnpm typecheck` + `pnpm test`；任何 `opts.propose`/`connectorWriteProposal` 模型路径残留即红 |

- 顺序理由：tender-radar 是外部工具最全、隐私/目标耦合最深的 profile，先切可验证 connector.invoke/resourceArgs/session-tool/高危/plugin scope 全部语义；report/contract/procurement/bid-writing 依赖 §2.8 导出与共享 executor，第二阶段验证路径二次分类/CAS/业务路径去执行化；knowledge-qa/文档读语义简单、但 `rag-cache` 是内部写例外，放第三阶段单独验证不误弹高危；memory 与 workflow tool step 连接收口与平台分支清理；最后才删除旧 propose/connectorRead 与灰度开关，删除前任一阶段失败都可移除 `P0B_UNIFIED_TOOLS` 条目回滚，删除后靠 git revert 回滚对应发布提交。

### 4.2 对现有测试的改法

| 测试文件 | 影响原因 | P0b 改法 |
| --- | --- | --- |
| `packages/approval/test/security-policy.test.ts` | 新增 `connector.invoke` auto read / memory capability / 高危 / human_required / requireApproval 规则 | 新增用例：connector-read allow `platform.connector-read`；connector write human_required ask `platform.human-required` memoryEligible session-tool；memory_auto allow `platform.trusted-memory`；memory_forget high-risk ask；`requireApproval:['read']` 方案甲可红；保留旧用例 |
| `apps/desktop/test/action-normalizer.test.ts` | externalToolDescriptors 统一 connector.invoke、resourceArgs、plugin scope、platform descriptors、pathListArgs、authorizeTarget | 更新/新增断言：`tender.status` 资源 `connector-target:connector-target:T-42` scope external；`personal.notes.save` scope plugin；无 target 工具固定 connector 资源；`document.read` 多路径；`knowledge.*`/`memory_*` 描述符；`report.export` 无 path 已有断言保持；`authorizeTarget` 高危/硬拒绝 |
| `apps/desktop/test/profile-policy.test.ts` | 新描述符集合与 `requireApproval` 方案甲；生产 profile yaml 清理断言 | 保留只读两项/未知条目拒绝；新增临时 grant `requireApproval:['read']` 行为测试（或在 security-policy）；新增读取 6 份 `approval.yaml` 断言键集、空 requireApproval、bid-writing 注释无旧链路口径 |
| `packages/agent-host/test/pi-runtime-tools.test.ts` | 非 read propose/read connectorRead 断言将失效 | 重写：`buildPiRuntimeTools` 只接收 `requestAction`；所有工具（含 `report.export`、`personal.notes.save`、`tender.generate_analysis`、`knowledge.search`、`document.read`）调用 `requestAction` 且不调用 handler/不接收 propose；`isError`/images/错误形状断言；移除旧 propose presentation 断言（presentation 改由 Main `buildApprovalPreview` 从 descriptor/action 生成：`approval` 文案由 `action-normalizer` 描述符 `presentation` 或 `writeToolPresentation` 处理，见下） |
| `packages/agent-host/test/connector-read.test.ts`、`pi-runtime-transport.test.ts`、`pi-sdk-runtime.test.ts`、`pi-runtime-supervisor.test.ts` | 移除 connectorRead/propose 绑定后这些断言失效或需保留协议退役验证 | 更新为 requestAction envelope 测试；删除或改写旧 connectorRead/propose 绑定断言；Phase 5 删除的 envelope 不再引用（`pi-sdk-runtime.test.ts:237-238` 的 connectorRead 源码断言改为 `requestAction:`/`runtimeActionEnvelope`） |
| `packages/agent-host/test/tool-registry.test.ts`、`coding-tools.test.ts`、`workspace-tools.test.ts` | `RegistryContext` 去掉 propose/connectorRead；外部工具走 requestAction | 把 `propose` 夹具去掉/改为 `requestAction`；新增 `document.read`/`knowledge.search`/外部工具经 requestAction 的用例；保留本地路径/拒绝用例 |
| `apps/desktop/test/ipc.test.ts` | reopen `decideApproval`、`requestExportReport` 返回形状/执行路径、contract export、memory 分支、report.export 旧直写断言 | 更新 report.export/decideApproval/requestExportReport 用例：`decideApproval` 不弹框/不 lease/不 execute；`requestExportReport` 返回 `{ok,approved,error?}` 等待完整 executor；旧 `decideApproval` 执行段断言改为共享 executor 测试；memory 分支测试迁到 engine harness；保留 owner/privacy/contract fence 回归 |
| `apps/desktop/test/contract-export-approval.test.ts`、`contract-export-ipc.test.ts` | 合同导出从 `decideApproval` 执行改为 ContractExportService 获批后调共享 executor | 更新夹具注入 `connectorActionExecutor`；断言 business-proposal 无 `action.*`、`verifyContractExportWorkspaceTarget` 在 bindSavePath 仍生效、export-log/成功/失败/取消/超时路径保留；contract-export-ipc 成功 mock 改为等待 executor |
| `apps/desktop/test/workflow-broker.test.ts`、`workflow-document-read.test.ts`、`workflow-knowledge.test.ts` | workflow tool step 改走 routeAction；broker.route 只剩业务确认 | 更新 `runTool` 调用签名/夹具; 断言 workflow tool step 走 routeAction；保留 `workflow.approval` 业务确认与 `workflowRuntimeTools` 断言 |
| `apps/desktop/test/memory-tools.test.ts`、`memory-round7-regression.test.ts`、`memory-r8-regression.test.ts`、`memory-audit-regression.test.ts` | `handleMemoryToolAction` 去掉 propose；memory_forget 改 engine | 更新为 descriptor/policy/router harness；保留 R8 owner/admission 回归、开关关闭、agent scope 校验；新增 memory_forget 高危两次确认/审计与 remember/search allow 断言 |
| `apps/desktop/test/document-access.test.ts` | P0 过渡 `HIGH_RISK_DENIED/SCOPE_DENIED` 将被替换 | 改名为/改为 `verifyDocumentReadTargets` 断言：硬拒绝仍拒、高危需 `approvedHighRisk:true`、trusted/external 经引擎 allow；旧 P0 过渡断言删除 |
| `apps/desktop/test/tender-radar-tools.test.ts`、`tender-radar-local-tools.test.ts` | 工具声明加 `resourceArgs`、unified executor 集成 | 既有 handler 单测保留；新增/扩展审批链路测试见 `tender-radar-approval-p0b.test.ts`；确认 local tests 不变 |
| `apps/desktop/test/tool-annotations-contract.test.ts` | 工具注册 ctx 换 requestAction、描述符 presentation/capability 变化 | `definitions()` ctx 去掉 propose/connectorRead 换 requestAction；externalToolDescriptors 断言保持 `approvalClass`/annotations 方向一致；工具 annotations 列表不变 |
| `apps/desktop/test/approval-inbox.test.tsx`、`approval-present.test.ts`、`approval-trust.test.tsx` | 新 proposal 字段/无 trust-dir for connector/session-tool；parent 关联 proposal | 新增/确认断言：session-tool 显示「本会话允许此工具」；connector.invoke/plugin 工具不显示「信任此目录」；高危无 session/trust；`parentProposalId`/`parentActionId` 不影响 `isPendingProposal`；高危二次确认弹窗 arm 两击 |
| `apps/desktop/test/app-workflow.test.tsx`、`preload-api.test.ts`、`packages/connectors/test/report.test.ts` | `requestExportReport` 返回类型/错误展示；reportConnector handler 退役 | 更新 preload/api mock 类型；App 错误分支断言；report 单测改用 `renderReportOutput`，handler 退役断言返回 `CONNECTOR_HANDLER_RETIRED` |
| `apps/desktop/test/approval-p0-acceptance.test.ts`、`audit-p1-acceptance.test.ts`、`approval-p2-acceptance.test.tsx` | P0/P1/P2 基线不应回退 | 不改断言，作为回归必须保持全绿；P0b 新断言放独立 P0b 验收文件 |

### 4.3 P0b 可红验收断言（展开到测试文件）

新增验收文件：`apps/desktop/test/approval-p0b-acceptance.test.ts`（真实磁盘 + runtime-action-router/connector-action-executor/audit harness），并配合下列既有/新增单测文件。每条断言必须可红（删掉对应实现会失败）。

| 编号 | 可实施断言（必须成立） | 测试文件与用例名（约定） | 删掉它会退回什么 |
| --- | --- | --- | --- |
| **P0b-A1** | `report.export` 无 `path` 参数可归一化（descriptor 无 `pathArgs`、`deferredTarget:'save-dialog'`，资源固定 `{kind:'connector', value:'report.export', scope:'external'}`）；engine 批准后 `bindSavePath` 弹保存框：取消不执行（`EXPORT_PATH_CANCELED`，audit `action.denied`，无 `report_exported`）；选普通路径可执行并 CAS 绑定 canonical path；选 `<dataDir>`/`C:/Windows`/`.env` 触发新的高危二次确认（确认前不写、拒绝/超时 `EXPORT_HIGH_RISK_DENIED` 不执行、两次点击后批准可写）；覆盖已有文件时确认卡/高危卡展示旧文件大小+sha256+前 20 行摘要，批准后备份文件存在且旧内容可恢复，模拟 rename/临时文件失败原文件字节不变；engine 路径审计事件为 `action.ask`(+二次 `action.ask`/`action.approved` 同 actionId)/`action.approved`/`action.denied`/`action.failed`，不写 `connector.export.failed` | `apps/desktop/test/action-normalizer.test.ts`（已有 report.export 无 path 用例保留）；新增 `apps/desktop/test/connector-action-executor.test.ts`：`report.export binds save path via CAS and writes atomically with backup`、`report.export cancels on save dialog cancel without write`、`report.export high-risk save path requires second confirm and denies before write`、`report.export overwrite preview/backup/atomic failure leaves original bytes`；`apps/desktop/test/approval-p0b-acceptance.test.ts`：`P0b-A1 engine report.export end-to-end` | 退回无 path 归一化失败、保存路径直写任意目录（`ipc.ts:5461-5482`、`report/index.ts:49-74`）、覆盖无预览/无备份/半写损坏、错误审计模式 |
| **P0b-A2** | 模型工具（`tender.*`、`personal.*`、`bid.create_project`、`report.export`、`memory_forget`、`memory_remember/search`、`knowledge.*`、`document.read`）全部经 `RuntimeActionRouter`/`evaluatePolicy`；`pi-runtime-tools.ts` 无 `opts.propose`/`connectorWriteProposal` 分支，options 无 `propose`/`connectorRead`；`buildPiRuntimeTools` 每个工具都调用传入的 `requestAction`（含 read）；`memory_forget` 高危二次确认，`memory_remember`/`memory_search` 平台 allow 0 ask；静态架构测试断言模型工具源码不存在绕过 `evaluatePolicy` 的 propose 分支 | `packages/agent-host/test/pi-runtime-tools.test.ts`：`routes every external/connector/memory tool through requestAction without propose`、`maps denied/failed action results to tool error`；新增 `apps/desktop/test/p0b-architecture.test.ts`：`model tools have no propose bypass`；`apps/desktop/test/memory-unified-approval.test.ts`：`memory_forget high-risk ask only deletes after approval`、`memory_remember/search allow through engine` | 退回 `pi-runtime-tools.ts:157` 两套审批并存、`requireApproval`/高危/记忆规则对 connector/外部工具失效 |
| **P0b-A3** | `requireApproval` 方案甲可红：临时 profile `requireApproval:['read']` 时工作区内 `read` 为 ask（`profile.require-approval`、`memoryEligible:null`），删除条目后恢复 allow；`externalToolDescriptors` 非 read 仍 `approval_class:'human_required'` ask；生产 6 个 profile 的 `approval.yaml` 键集仅 `requireApproval`/`timeoutMs`、`requireApproval` 全为 `[]`、bid-writing 注释无旧链路描述；`normalizeProfilePolicy` 拒绝未知条目/非法 timeout、忽略退役字段 | `packages/approval/test/security-policy.test.ts`：`requireApproval is a tightening on top of allow`；`apps/desktop/test/profile-policy.test.ts`：`production approval yaml only contains requireApproval and timeoutMs`、`requireApproval 方案甲 integration` | 退回 `requireApproval` 被 `human_required` 抢先短路成死配置、重复条目回潮或退役字段复活 |
| **P0b-A4** | tender-radar 迁移：读工具 0 ask 且 `sessionPromptGuard`/主体校验/`validateProposalTarget`/local principal 隐私隔离仍生效；`tender.generate_analysis` 高危二次确认（risk high-risk、无本会话/信任按钮、两击才批准）；`tender.status` 等普通外部写 ask 一次且提供「本会话允许此工具」（无「信任此目录」），选本会话后同工具同 target 第二次 0 ask，换 target 再 ask；`personal.*` 本地 agent-data 写走 connector.invoke/plugin scope，审计有 `action.ask`/`action.approved` 且 **无** `trust-dir.added`/无「信任此目录」按钮，选 trust-dir 被拒 `INVALID_APPROVAL_SCOPE`；`bid.create_project` contextHandoff 行为/结果不回退；`knowledge.fetch_document` 的 `rag-cache` 内部写保持 allow（0 ask、无高危确认）；`document.read`/`knowledge.search` 同套 allow 与高危/硬拒绝规则 | 新增 `apps/desktop/test/tender-radar-approval-p0b.test.ts`：`tender reads stay 0 ask with privacy guard and target checks`、`tender generate_analysis requires high-risk double confirmation`、`tender status asks once and supports session allow per target without trust dir`、`personal writes use plugin scope with audit and no trust dir`、`bid create project keeps contextHandoff`；新增 `apps/desktop/test/knowledge-qa-approval-p0b.test.ts`：`knowledge fetch document rag-cache write stays allow without high-risk ask`；新增 `apps/desktop/test/document-read-unified.test.ts`：`document read allows trusted/external and requires high-risk confirm for protected targets`；`apps/desktop/test/approval-p0b-acceptance.test.ts`：`P0b-A4` | 退回外部写绕过引擎、tender 隐私保护削弱、personal.* 误弹目录信任、knowledge 问答因 `<dataDir>` 高危每次弹窗、document.read P0 过渡误拒/误放 |
| **P0b-A5** | workflow tool step（`workflow.ts:417-530`）走统一引擎：`runTool` 对 read/写/外部都构造 `RuntimeActionRequest` 调用 `routeAction`/actionRouter，不再直接 handler 或 `broker.route(connectorWriteProposal)`；全仓 `broker.route`/`gate.submit` 调用点仅剩业务确认（`workflow.approval`、`requestExportReport`、`ContractExportService`，以及业务 broker 内部 `broker.request`）；测试列出全部调用点 | 新增 `apps/desktop/test/workflow-tool-step-p0b.test.ts`：`workflow tool steps route through unified action router for read and write`；`apps/desktop/test/p0b-architecture.test.ts`：`broker.route call sites are only business confirmations`；更新 `workflow-broker.test.ts`/`workflow-document-read.test.ts`/`workflow-knowledge.test.ts` | 退回 `workflow.ts:516-529` 第二条策略旁路，半模型写绕过 `evaluatePolicy` |
| **P0b-A6** | Phase 5 终态：`decideApproval` 只做 `gate.decide` + `broker.decide`（+ 返回 canonical proposal / owner 失败处理），不再弹保存框、不再 `gate.updateApprovedPayload`、不再自行 `CapabilityGateway.issue`/`execute`/`rt.executor.execute`、不再做合同 fence 执行；lease/执行只在执行器/路由获批后发生；`connector-action-executor` 复核 target/payloadHash/CAS；`workflow.approval` 业务确认仍能经 decideApproval 完成；P0b-A7/A8 的业务路径由调用方执行。Phase 0–4 临时 legacy 执行分支只能服务未迁移旧 propose，business-proposal 与 `P0B_UNIFIED_TOOLS` 工具必须被跳过 | `apps/desktop/test/approval-p0b-acceptance.test.ts`：`P0b-A6 decideApproval never issues lease or executes`；`apps/desktop/test/ipc.test.ts` 更新 use case；`apps/desktop/test/workflow-broker.test.ts` workflow.approval 回归；`p0b-architecture.test.ts` 终态无 legacy 分支 | 退回 `ipc.ts:5420-5628` 直接发 lease/执行旧路径，绕过共享执行器与目标绑定；或灰度期旧分支误执行已迁移/业务 proposal |
| **P0b-A7** | 渲染层 `requestExportReport` 保留 broker/Gate 业务确认（`auditMode:'business-proposal'`），批准后显式调用共享 `connectorActionExecutor.executeApprovedExport`：弹保存框、完成路径分类/高危二次确认/覆盖预览/备份/原子写/CAS/lease/执行并写出文件；成功后追加 `report_exported` 并返回 `{ok:true,approved:true}`；`decideApproval` 全程未执行；`proposal.created/approved/denied/expired` 过渡保留且 `payload_summary` 仅 `{toolName,target}` 元数据；二次确认新建 `parentProposalId` 关联 Gate proposal（继承 `timeoutMs`/预置预览/risk）并走 `HighRiskApprovalDialog`/`ApprovalCard`；返回类型/preload/App 错误展示同步 | `apps/desktop/test/approval-p0b-business-export.test.ts`：`requestExportReport waits for full executor and returns ok only after disk write`、`requestExportReport cancellation/high-risk/overwrite cancel returns ok:false approved:false`、`requestExportReport appends report_exported only on success`；`apps/desktop/test/ipc.test.ts`/`app-workflow.test.tsx`/`preload-api.test.ts` 更新 | 退回 `requestExportReport` 依赖 `decideApproval` 执行（A6 后无人执行）、返回 `approved:true` 但未落盘、两套边界判定 |
| **P0b-A8** | 业务路径在 `auditMode:'business-proposal'` 下：① 保存框取消/覆盖取消/高危拒绝/超时；② 备份失败或原子写失败：均**不出现任何 `action.*` 行**，取消/拒绝/超时写 `proposal.denied`/`proposal.expired` + `execution.blocked`，备份/原子写失败写 `proposal.failed` + `connector.export.failed`，写 `rt.errors` error-store，`requestExportReport` 返回 `{ok:false,approved:false,error}` 且不写 `report_exported`；模型工具路径（`engine-action`）对应场景改写 `action.denied`/`action.failed` 且不写 `connector.export.failed`；成功业务路径写 `proposal.executed` + `connector.*`，engine 成功不重复写 `action.approved`（`CONNECTOR_AUDIT_EVENTS` 锁定） | `apps/desktop/test/approval-p0b-business-export.test.ts`：`business-proposal export audit matrix has zero action.* rows`、`engine-action export audit matrix uses action.denied/failed`；`apps/desktop/test/connector-action-executor.test.ts` 对应事件断言 | 退回共享 executor 在业务路径误写 `action.*`、取消/拒绝/失败无审计、`approved:true` 但未写出文件 |
| **P0b-A9** | 未声明工具拒绝：`contract-review` 请求 `write`/`tender.status`、`knowledge-qa` 请求 `report.export`、`memory` 关闭或未启用时请求 `memory_forget` → `status:'denied'`、`ruleId:'profile.tool-not-declared'`、`error.code:'TOOL_NOT_DECLARED'`，不触发执行/文件写/外部调用，写 1 条 `action.denied` 元数据（`ruleId:'profile.tool-not-declared'`）；声明内的工具正常通过 | 新增 `apps/desktop/test/profile-declared-tools.test.ts`（或 `approval-p0b-acceptance.test.ts`）：`undeclared tools are denied before normalization and execution`；`packages/agent-host/test/tool-registry.test.ts` 未知工具仍抛错 | 退回当前只有 `handleConnectorRead` 检查外部读、requestAction 伪造跨 profile 工具可越权 |
| **P0b-A10** | 文档/知识读统一：`document.read` 工作区/input/scratch/信任目录/外部普通路径 allow（0 ask 或按 P0 外部读规则），`.env`/`<dataDir>`/`C:/Windows`/`~/.ssh` 触发高危二次确认（批准前不返回内容，批准后身份/parent/`reparse`/硬链接复核通过才读），硬链接别名/`.sparkii`/根硬拒绝；`knowledge.search`/`knowledge.fetch_document` 0 ask 且保留 `tool.read`/grounding/rag-cache 路径清洗；P0 过渡 `HIGH_RISK_DENIED/SCOPE_DENIED` 不再作为统一引擎结果 | `apps/desktop/test/document-read-unified.test.ts`：`document.read high-risk requires approval and revalidates identity`、`document.read hard denies aliases and .sparkii`；`apps/desktop/test/knowledge-qa-approval-p0b.test.ts`；`apps/desktop/test/document-access.test.ts` 改写 | 退回 P0 过渡拒绝高危/信任文档（无法批准）或漏掉高危二次确认/身份复核 |
| **P0b-A11** | 记忆统一：`memory_remember`/`memory_search` 经 router allow `platform.trusted-memory`（0 ask、无 action.allowed、保留 memory.* provenance 无 query 正文）；`memory_forget` 高危二次确认（两次点击、无本会话/信任按钮），拒绝/超时/owner 变化不删，批准后只删命中条目且保留 R8 owner/admission 校验；`memory_*` 状态在 profile 未启用 memory 时按未声明拒绝；gate 不写工具动作 proposal.* | `apps/desktop/test/memory-unified-approval.test.ts`：`memory tools route through action router and keep provenance redaction`、`memory_forget requires high-risk confirmation and respects owner revocation`；`memory-tools.test.ts`/`memory-r8-regression.test.ts` 更新 | 退回 `ipc.ts:818-833` 特判与 `memory/tools.ts:83-92` propose 绕过、记忆删除不在统一高危确认/审计内 |
| **P0b-A12** | 授权/CAS/目标复核：`ExecutionAuthorization` 缺 `approvedHighRisk:true` 对高危路径返回 `HIGH_RISK_UNAPPROVED`；`actionId`/`approvedPayloadHash` 不匹配、篡改 payload → `AUTHORIZATION_INVALID`/`PAYLOAD_CHANGED`；`updateApprovedPayload` 对 stale/replaced/privacy-redacted proposal 返回 `undefined` → `APPROVAL_INVALIDATED`；保存对话框后目标被替换/父链变化/reparse/硬链接 → `TARGET_DENIED`/`TARGET_CHANGED` 不写；`report.export` engine 二次确认 proposal 的 `parentActionId`/`parentProposalId` 双绑不匹配 → `validateApproval` 返回 null/拒绝 | `apps/desktop/test/connector-action-executor.test.ts`：`rejects stale CAS and target changes before write`、`rejects high-risk without main authorization`；`apps/desktop/test/approval-p0b-acceptance.test.ts`：`P0b-A12` | 退回可伪造 auth/绕过 CAS 换路径/目标变化后写错文件 |
| **P0b-A13** | 灰度/退役终态：Phase 5 后 `p0b-rollout.ts` 与 `unifiedTools` 字段删除，`buildPiRuntimeTools`/`tool-registry`/`pi-sdk-runtime` 无 `propose`/`connectorRead` 参数或调用，`ipc.ts` 无 `bindProposalRequests`/memory propose 分支，`workflow.ts` 无 `onProposal`/`broker.route(connectorWriteProposal)`；旧 `pi-sdk-runtime.test.ts` 的 connectorRead 源码断言更新；`rg` 静态扫描（`propose:|connectorWriteProposal\(` 在模型路径/`onProposal`/`connectorRead:` 于工具注册）为 0（业务确认与内部 broker.request 除外） | `apps/desktop/test/p0b-architecture.test.ts`：`legacy propose and connectorRead tool routing are removed`；Phase 1–4 期间对应灰度为 `P0B_UNIFIED_TOOLS` 逐工具开启测试 | 退回灰度开关变永久死配置或残留第二条模型提案通道 |

### 4.4 验收执行命令

- 单文件/阶段：`pnpm vitest run packages/approval/test/security-policy.test.ts packages/approval/test/action-contract.test.ts apps/desktop/test/action-normalizer.test.ts apps/desktop/test/connector-action-executor.test.ts apps/desktop/test/approval-p0b-acceptance.test.ts apps/desktop/test/tender-radar-approval-p0b.test.ts apps/desktop/test/knowledge-qa-approval-p0b.test.ts apps/desktop/test/memory-unified-approval.test.ts apps/desktop/test/workflow-tool-step-p0b.test.ts apps/desktop/test/profile-declared-tools.test.ts`
- 全量：`pnpm typecheck` 与 `pnpm test`（保留 P0/P1/P2 既有验收 `approval-p0-acceptance.test.ts`、`audit-p1-acceptance.test.ts`、`approval-p2-acceptance.test.tsx` 全绿）。

## 5. 失败模式、审计归属与安全边界

### 5.1 失败模式与错误处理

| 场景 | 行为 | 错误码 / 审计 / UX |
| --- | --- | --- |
| profile 未声明工具 | 不 normalize/不执行；`action.denied` 元数据（rule `profile.tool-not-declared`） | `TOOL_NOT_DECLARED`；工具返回结构化错误；无外部/文件副作用 |
| 归一化失败（缺 target/pathList、非法参数、unknown） | 不执行；`action.denied` | `ACTION_NORMALIZATION_FAILED` / `INVALID_TARGET` / `UNKNOWN_TOOL`；模型见 error |
| 策略 deny（硬拒绝/plan/未授权/input 写等） | 不执行；`action.denied` | 既有 ruleId（`platform.critical-target`/`platform.trust-anchor`/`platform.capability-not-granted` 等）；`POLICY_DENIED` |
| 高危 ask 被拒绝/超时/审计失败 | 不执行；拒绝写 `action.denied`；审计失败不弹窗返回 `AUDIT_FAILED`（沿用 `runtime-action-router.ts:394-405` fail closed）；不授予会话记忆/信任目录 | `USER_DENIED`/`EXPIRED`/`AUDIT_FAILED`；UI 移除 pending 并提示 |
| connector 读/写执行失败（工具返回 `{ok:false}`、外部服务错误、privacy/target 失败、knowledge IO） | router 写 `action.failed`（engine）；保留 `connector.*`/`tool.*` provenance；不重试静默回退旧 propose | 原错误码（`CONNECTOR_DENIED`/`PRIVACY_DENIED`/`PRINCIPAL_DENIED`/`TARGET_DENIED`/`SESSION_ISOLATED`/`CONNECTOR_IO`/`LOCAL_TOOL_FAILED`）；工具 isError |
| `report.export` 保存框取消 / 硬拒绝 / 高危拒绝 / 覆盖取消（engine） | 不写文件、不写 `report_exported`；`action.denied`（分别 `report.export.path-canceled`/`report.export.target-denied`/`platform.high-risk-confirm`/`report.export.overwrite-confirm`） | `EXPORT_PATH_CANCELED` / `TARGET_DENIED` / `EXPORT_HIGH_RISK_DENIED` / `EXPORT_OVERWRITE_CANCELLED` |
| `report.export` 备份/原子写/目标变化/IO 失败（engine） | 不替换原文件；临时文件清理；目标字节不变；`action.failed`（不写 `connector.export.failed`） | `BACKUP_FAILED` / `ATOMIC_WRITE_FAILED` / `IO_FAILED` / `TARGET_CHANGED` / `TARGET_DENIED` |
| CAS 绑定失败（`updateApprovedPayload` 返回 undefined / stale / privacyRedacted / hash 失效） | 不执行、不写文件；engine `action.denied`（`approval.invalidated`）；business 写 `proposal.denied` + `execution.blocked` | `APPROVAL_INVALIDATED`；写 error-store；不写 `report_exported` |
| `ExecutionAuthorization` 不匹配 / 缺高危批准 | 执行器拒绝，不落盘；engine `action.failed`（或 denied 按错误类型） | `AUTHORIZATION_INVALID` / `PAYLOAD_CHANGED` / `HIGH_RISK_UNAPPROVED`；不重试绕过 |
| `report.export` business-proposal 保存框/高危/覆盖/超时/备份/原子写失败 | 不写文件、不写 `report_exported`、`rt.errors` 追加；按 `CONNECTOR_AUDIT_EVENTS['business-proposal']` 写 `proposal.*` + `execution.blocked` 或 `connector.export.failed`；**无 `action.*`**；返回 `{ok:false, approved:false, error}` | `EXPORT_PATH_CANCELED` / `EXPORT_HIGH_RISK_DENIED` / `EXPORT_OVERWRITE_CANCELLED` / `TARGET_DENIED` / `BACKUP_FAILED` / `ATOMIC_WRITE_FAILED` / `APPROVAL_INVALIDATED`；renderer 展示 `error.message` |
| `requestExportReport` 审批被拒/超时 | 未进入 executor 或二次确认被拒；`broker.route` 返回 denied/expired；handler 写 `proposal.denied`/`proposal.expired` + `execution.blocked`（Gate 业务审计）、写 error-store、返回 `{ok:false, approved:false, error}`；不写 `report_exported` | `EXPORT_DENIED`/`EXPORT_APPROVAL_EXPIRED`/`EXPORT_HIGH_RISK_DENIED`/`EXPORT_OVERWRITE_CANCELLED` |
| 合同导出路径校验失败/工作区变更/目标篡改 | `contractBindSavePath`/执行前 `verifyContractExportWorkspaceTarget` 失败；不写；business 审计 `proposal.failed` + `connector.export.failed` 或取消类 `execution.blocked`；保留 `export-log.json` 失败记录与现有错误码 | 既有 `EXPORT_WORKSPACE_CHANGED`/`EXPORT_TARGET_INVALID`/`EXPORT_WRITE_FAILED` 等（`export-service.ts:624-700` 映射保留） |
| 外部工具 target/privacy 复核失败（`tender.*`/personal 写后台变更、privacy 撤销、role 失效） | 不调用外部写/不写本地 agent-data；`sessionPromptGuard`/validateTarget 错误；engine 写 `action.failed` + `execution.blocked`（metadata）；返回 `{ok:false,error}` | `PRIVACY_DENIED`/`PRINCIPAL_DENIED`/`TARGET_DENIED`/`SESSION_ISOLATED`/`CONTEXT_OPEN_UNAVAILABLE`（bidImporter 失败原码） |
| `bid.create_project` contextHandoff 失败 | 不创建/复用半成品（沿用命令内部回滚与 `context.blocked` 审计）；不退回旧 propose 创建第二会话 | `CONTEXT_OPEN_UNAVAILABLE`/`CONTEXT_BLOCKED`/导入原错误码 |
| `knowledge.fetch_document` 缓存写失败/IO | 不返回不存在的路径；engine 失败写 `action.failed`；保留 `tool.read.failed` 语义 | `CONNECTOR_IO`/`PLATFORM_BACKEND_UNSUPPORTED`；错误可重试 |
| 审计写入失败（ask/approved/failed 关键路径） | 沿用现有 fail closed：`action.ask` 写失败不弹窗 `AUDIT_FAILED`；批准写失败不执行并回滚 trust-dir；拒绝类写失败仅日志 | `AUDIT_FAILED`；不产生执行副作用 |
| 灰度开关工具运行异常 | 不自动回退旧 propose（防止绕过策略）；返回失败/错误并记日志/error-store；运维回滚 `P0B_UNIFIED_TOOLS` 或 revert | 对应工具错误码；不影响已迁移其他工具 |

### 5.2 审计归属（与主 spec §4.1/P1-A2 一致）

| 事件 | 归属/写入者 | engine-action（模型工具） | business-proposal（requestExportReport/ContractExportService/业务 workflow） |
| --- | --- | --- | --- |
| `action.ask` / `action.approved` / `action.denied` / `action.allowed` / `action.failed` | 引擎/Router 唯一写（`runtime-action-router.ts`） | `action.ask`+`action.approved`（无二次确认时 1 次）；高危/覆盖二次确认以同一 `actionId` 追加 `action.ask`/`action.approved`（或拒绝 `action.denied`）；失败 `action.failed`；成功不写 `action.executed`；`platform.connector-read`/`platform.trusted-memory` 不写 `action.allowed` | **绝不写**（由 handler/executor 不调用引擎审计实现保证） |
| `proposal.created/approved/denied/expired/cancelled` | `ApprovalGate`（`gate.ts:63-69,82-88`，仅 `isBusinessAuditedProposal`） | 不写（`auditMode:'engine-action'` → `isBusinessAuditedProposal` false；`caller` 工具动作也不写） | 保留，`payload_summary` 仅 `{toolName,targetSystem}` 元数据（P0 已改 `gate.ts:63-69`）；二次确认新建 proposal 也按此规则写元数据 |
| `proposal.executed` / `proposal.failed` / `connector.export.failed` / `execution.blocked` | `connector-action-executor`/业务 executor | 不写 `connector.export.failed`；`execution.blocked` 仅安全拒绝/目标复核失败场景（metadata），失败主事件 `action.failed`/`action.denied` | 成功 `proposal.executed` + `connector.*`；取消/拒绝/超时 `proposal.denied/expired` + `execution.blocked`；备份/原子写/IO/CAS 失败 `proposal.failed` + `connector.export.failed`；均无 `action.*` |
| `gateway.lease-issued` / `gateway.execution-blocked` | `connector-action-executor`/Router 的执行 provenance（`ipc.ts:5542-5556` 逻辑迁入 executor，`ipc.ts:5584-5598` 对应） | 保留元数据（actionId/fingerprint/payloadHash，无正文）；不算入决策事件上限 | 同样保留 provenance |
| `tool.read` / `tool.read.denied` / `tool.read.failed` | `connector-action-executor.executeConnectorRead`（knowledge/document/ontology 路径） | 保留元数据（`documentReadAuditSummary`/`searchAuditSummary`/ontology 脱敏，`ipc.ts:2681-2687,2774-2780`）；不写 query/正文/ontology 原文 | 同 engine 读路径（合同导出/文档读不冒充模型决策） |
| `connector.*` / `connector.request*` / `connector.tool.*` / `connector.target.*` / `connector.local-action.*` | `external-service.ts`/implementation provenance | 保留（tool/target/action/requestId/结果规模，无正文）；`local-tool.completed` 等不重复计入 decision 行 | 保留；`contract export` 成功可写 `connector.*` |
| `memory.remember` / `memory.search` / `memory.forget` | `executeMemoryToolAction` provenance（`memory/tools.ts`） | 保留（scope/id、length+sha256、removed 数，无 query 正文）；`memory_forget` 决策事件由 engine 写 `action.*`，provenance 不重复计入 ≤2 | 无（memory 不属业务 proposal） |
| `trust-dir.added`/`trust-dir.removed`/`approval.session-granted` | Router/trusted-dir store（`trusted-dirs.ts:180-210`、`runtime-action-router.ts:224-236`） | 仅路径外部写/会话记忆授予时发生；connector/plugin/personal 不产生 `trust-dir.added`；高危永不进入记忆/信任 | 不产生（业务导出不经信任目录） |
| `workspace-file.*` denied/failed | WorkspaceFileService（不变） | P0/P1 既有规则不变 | 不变 |
| `payload_summary` | 所有审计写入 | 仅白名单元数据（ruleId/reason、path/hash、shell sha/len/cwd、memory hash）；无命令/文件内容/base64/query 原文；`action.*` 不写正文；`report.export` 不写导出正文 | `proposal.*` 仅 `{toolName,targetSystem}`；`export-log.json` 为业务本地日志不含 base64（保留现有校验） |

- 计数口径：无二次确认的普通外部写（engine）成功至多 `action.ask` + `action.approved` 2 条决策事件（不含 `gateway.*`/`connector.*`/`tool.read`/`target.*` provenance）；高危/覆盖二次确认同 actionId 追加不计入 2 条上限；`business-proposal` 不产生任何 `action.*`，不计入模型工具决策上限。P0b 不改 `audit` 表结构/归档策略，沿用 P1 已落实现。

### 5.3 安全边界

1. **唯一决策权威**：所有模型工具（本地/shell/connector/外部/专用/记忆/文档/知识/workflow tool step）在 Main 经 `ActionNormalizer → evaluatePolicy`；`ApprovalGate` 只存待决状态/UI 传输；渲染层与 Utility 不决策；`ExecutionAuthorization` Main-only、不在 RuntimeActionRequest/action payload。
2. **路径边界复用**：`report.export` 保存路径走 `ActionNormalizer.authorizeTarget`（同一 `classifyPath`：硬拒绝 → 凭据/配置段名高危 → TaskGrant 本体 → 其他高危根 → 信任目录/外部），保存对话框不豁免；`document.read` 路径复核同一分类与批准后身份/父链/reparse/硬链接/`.sparkii` 检查；硬拒绝目标不做「确认放行」。
3. **target/主体/隐私重校验**：外部工具执行前执行 `validateProposalTarget`/`teamTarget`/角色校验（remote），执行前后 `sessionPromptGuard`；local executor 校验 session principal、`privacy` 开关、`containsContactData`/字段约束；`bid.create_project` 保留 `contextHandoff` 单次导入命令与 `context.opened/blocked` 审计；任何失败不写外部/local store。
4. **CAS/EXPIRED/失效**：`updateApprovedPayload` 基于 canonical approved proposal 对象身份做 CAS（`gate.ts:103-119`）；权限审批超时按 profile `timeoutMs`（`gate.ts:113-126`）；任务撤销/owner/admission 变化/隐私脱敏/目标 identity、parent、payloadHash 变化任一发生即 `APPROVAL_INVALIDATED`/`TARGET_CHANGED`，不执行；`CapabilityGateway` lease 5 分钟上限/一次性冻结指纹复核（`capability-gateway.ts:50-135`）。
5. **未声明工具**：router 第 0 步按 profile `tools`（+启用 memory 工具）拒绝，防伪造 Runtime 请求跨 profile 调用；外部/连接器执行器再做 defense-in-depth 断言。
6. **高危**：`platform.high-risk-confirm` 每次必问、两次点击、无「本会话允许」「信任此目录」；不做静默放行/记忆；red warning 文案固定（`HIGH_RISK_WARNING_COPY`，`present.ts:6-7`）；批准后仍复核目标身份才写。
7. **信任目录**：只对路径外部写 `platform.external-write` 生效（`runtime-action-router.ts:212-215`）；connector/plugin/personal/memory 写不提供也不接受 trust-dir；高危目录永远不能加入信任目录（P0 `trusted-dirs.ts` 保留）。
8. **`knowledge.fetch_document` 内部缓存**：仅允许固定 `<dataDir>/rag-cache` 下的清洗段名路径，不使用通用 path 权限/不因 dataDir 高危弹窗；不得把缓存路径暴露为模型可控目标；缓存失败时不返回伪造路径。
9. **`personal.*` 本地 agent-data**：descriptor `local:true` → resource scope `plugin`、capability connector.invoke；store 访问由 `AgentDataService`/`tender-radar-personal-store.ts` 在 Main 完成；无信任目录按钮；只有一次/本会话允许此工具；审计无正文。
10. **`report.export` 内容与路径**：模型参数可含导出 content/正文用于生成 docx，但审计不存正文/base64；保存路径只取 Main 对话框返回值并经 canonical；覆盖预览仅前 20 行且凭据不展示；备份位于 `<dataDir>/workspace-backups/...`（7 天清扫由 P0 既有 `workspace-backup.ts:81-86` 与启动清扫保留）。

### 5.4 明确不做范围（YAGNI）

1. 本 PR 只新增本 spec 文档，不改任何代码、配置、测试或依赖。
2. 不改 P0/P1/P2 已落地的本地信任域/硬拒绝/高危/原子写/备份/审计分层/会话 JSONL 内容策略（除本 spec 明确列出的 P0b 迁移点）；不回退已有 P0/P1/P2 验收用例。
3. 不做新 OS 沙箱（AppContainer/Docker/WSL/VM）、不改 `HostShell`/Job Object/env 白名单/命令安全分级；不新增 MCP/codemode/网络域或外部服务注册。
4. 不重写业务确认 UI 交互：`workflow.approval`、`requestExportReport` 的 Gate 业务确认 UI、tender 渲染层 `ConfirmModal`、设置页确认框保持现有业务语义；仅更新 `requestExportReport` 返回错误形状/错误展示与 `parentProposalId` 关联元数据（复用现有 `ApprovalInbox`/`ApprovalCard`/`HighRiskApprovalDialog`）；不做新的审批中心/UI 设计。
5. 不新增业务功能：不新增 tender/bid/contract/procurement 工具、不改业务算法/解析/外部服务协议/模型路由/登录；不改 `contract-review` 导出文件名规则/目录/`export-log.json` 格式；不改 tender privacy 规则/contact redaction/分析计费逻辑。
6. 不做审计归档浏览/清理、云审计上传/集中审计/跨设备信任目录同步/审计加密；不改 `audit.db` 表结构或 P1 迁移；不改 Pi 会话 JSONL 结构/导出/压缩；旧归档不重写。
7. 不做历史数据/旧会话/旧配置迁移之外的新迁移工具；不删除旧批准/审计历史；不做旧 `permission_mode` 数据清洗（P0 已保留列只读兼容）。
8. 不做旧 `propose`/`connectorRead` 协议长期双轨：它们只在 §4.1 Phase 1–4 临时灰度期保留，Phase 5 必须删除；不把灰度开关写进 settings/profile/用户可配项。
9. 不把 `report.export` 保存路径改为模型可选参数；不允许 renderer 传路径；不改 `reportConnector` 对外的工具 schema（仍无 `path` 必填/属性，`packages/connectors/src/report/index.ts:79-106` 保持不变）。
10. 不调整 owner 定稿口径之外的高危目录清单、凭据规则、外部读 allow（2026-12-01 口径）与 P0 信任目录存储键/撤销语义。

## 6. 自查清单

- [x] 无未定占位/未决项：所有类型、错误码、路径、字段、阈值、方案取舍均给出明确取值；无待补章节。
- [x] 内部一致：`connector.invoke` 统一能力、`resourceArgs`/`pathListArgs`/`fixedResources`/`resourceScope` 与现有一切 `action-normalizer.ts` 契约一致；`ConnectorActionExecutor`/`CONNECTOR_AUDIT_EVENTS` 与 `connector-contract.ts:1-58` 一致；`Proposal` 的 `parentProposalId`/`parentActionId`/`timeoutMs`/`preview`/`risk` 字段与 `proposal.ts:11-45` 一致；`ExecutionAuthorization` 与 `types.ts:136-140` 一致；审计事件与主 spec §4.1/P1-A2 矩阵一致；P0b-A1..A13 覆盖主 spec §7 原 P0b-A1..A8 并扩展可实施断言。
- [x] 范围可拆：§4.1 给出 6 个阶段/可拆 PR、逐工具灰度集合与回滚方式；每阶段有独立测试文件与退出标准。
- [x] 现状物证准确：§1 所有 file:line 均按当前 main（`8f619870`）复核；已如实反映 P0/P1/P2 已落地状态（含 `approval.yaml` 已清空 `requireApproval`、`document-access.ts` P0 过渡、`decideApproval` 仍执行、`pi-runtime-tools.ts` propose 仍在、`memory_*` 特判仍在、Task 18 契约已存在）。
- [x] 每条机制结论均有代码路径或新增文件路径：新增 `apps/desktop/electron/main/security/connector-action-executor.ts`、`apps/desktop/electron/main/security/p0b-rollout.ts`；修改点覆盖 `packages/approval/src/security/{types,policy,connector-contract}.ts`、`packages/config`、`packages/connectors/src/{external-tools,report/index,tender-radar/tools}.ts`、`packages/agent-host/src/{pi-runtime-tools,tool-registry,pi-sdk-runtime,runtime-actions,memory-tools}.ts`、`apps/desktop/electron/main/{ipc,workflow,runtime,saddle}.ts`、`apps/desktop/electron/main/security/{action-normalizer,runtime-action-router,connector-action-executor,document-access,atomic-file,workspace-backup,approval-memory,profile-policy}.ts`、`apps/desktop/electron/main/memory/tools.ts`、`apps/desktop/electron/main/tender-radar-local-tools.ts`、`apps/desktop/electron/main/external-service*.ts`、`apps/desktop/electron/preload/{api,api-types}.ts`、`apps/desktop/src/App.tsx`、各 profile `security/approval.yaml` 与测试文件。
- [x] 与主 spec/P0/P1/P2 不冲突：不修改已合入行为（除 P0b 明确项：report.export 保存路径二次授权/CAS/原子写备份、decideApproval 去执行化、memory_* 去特判、document.read 从 P0 过渡转统一引擎、connector/外部/专用工具接入、workflow tool step 收口、approval.yaml 注释与配置校验）；不回退既有 P0/P1/P2 验收断言。
- [x] 歧义消解取值明确：`requireApproval` 采用方案甲；`externalToolDescriptors` local 工具统一 `capability:'connector.invoke'` + `scope:'plugin'`；`document.read` 用 `pathListArgs:['documents']`；`memory_*` 新 capability 与资源；`report.export` 二次确认 `parentActionId`（engine）/`parentProposalId`（business）关联规则；CAS 后重新构造 auth 的时机；`platform.connector-read`/`platform.trusted-memory` 零审计 allow 与其余 allow 行规则；Phase 5 删除灰度文件和旧 propose/connectorRead 通道。
