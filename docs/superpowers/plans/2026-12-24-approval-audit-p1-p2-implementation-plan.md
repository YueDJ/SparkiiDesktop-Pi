# Approval & Audit Redesign P1 + P2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> 本计划使用 `superpowers:writing-plans` skill 产出，只新增此文件（docs-only PR）。实施阶段按任务逐条勾选执行，每个 Task 一个独立 commit / 评审门。

**Goal:** 按 `docs/superpowers/specs/2026-12-24-approval-audit-redesign-design.md` 的 P1 + P2 范围，把安全审计收敛为「决策/安全元数据且无正文、区内/信任目录成功 CRUD 零行、不再双写、导出按筛选、旧库可迁移」，并把 Pi 会话 JSONL 收敛为唯一内容载体（write/edit 引用化、read/bash 上限与 TTL、历史迁移、恢复/投影/工具卡兼容、annotations 契约与未入 execute 调用的兜底审计）。

**Architecture:** P1 在 `@sparkii/approval` 的 `AuditStore` 上做两列 schema 迁移（`risk`/`scope`）与 v2 数据迁移，Main 的 `RuntimeActionRouter` 只按矩阵写 `action.*` 决策事件（成功 CRUD 零行、无 `action.executed`），`ApprovalGate`/`ConnectorExecutor` 只对业务 proposal（`workflow.approval`、渲染层导出业务确认）保留元数据 `proposal.*`，工具动作一律归引擎。P2 在 `@sparkii/agent-host` 新增无 IO 的 `session-content-policy.ts`，由 `knowledge-redaction.ts` 的灌盘/`getBranch` 包装与 Main 的 `knowledge-scrub.ts` 历史清扫共用，`pi-sdk-runtime.ts` 只补只读 `context` hook 与 `tool_execution_end` 兜底审计，不注册 `tool_call`/`tool_result` 审批闸门。

**Tech Stack:** TypeScript 6、Electron Main（Node 22 ESM）、React 19 renderer、vitest 4（root `vitest.config.ts`，`packages/**/test/**/*.test.ts` 与 `apps/**/test/**/*.test.{ts,tsx}`）、pnpm 9、SQLite（better-sqlite3）、Pi `@earendil-works/pi-coding-agent@1.11.0`。

**Spec:** `docs/superpowers/specs/2026-12-24-approval-audit-redesign-design.md`（PR #168，R4 PASS）；P0 已合并于 `9e10caf3`，本计划以当前 main 代码与 P0 实施结果一致为前提，只覆盖 P1 + P2，不实施 P0b。

## Global Constraints

- 只新增本计划文件；实施分支从 `origin/main`（含 `9e10caf3` 及之后提交）新开，不 merge/rebase 到 main；P1/P2 实施任务不得修改本 spec。
- P0b 不是本计划范围：`pi-runtime-tools.ts` 的非 read `propose` 旁路、`connector-action-executor.ts` 实现、`report.export` 保存路径二次授权、profile `approval.yaml` 迁移、workflow tool step 收口、`decideApproval` 去执行化都留在 P0b。P1 只改审计归属/事件矩阵，不提前改 P0b 的执行语义。
- 审计字段（§4.1）：`audit` 表新增 `risk TEXT`、`scope TEXT`（P1 迁移 `2026-12-24-audit-v2`）；`payload_summary` 永不存正文，只允许 `ruleId+reason`、shell `{ruleId, reason, commandSha256, commandLength, cwdKey}`、工具白名单元数据；`safe` 路径元数据只含路径/哈希/大小/规则/工具名/目标 ID。
- 审计行数规则（§4.1，P1 否定式核心）：工作区/信任目录内成功的 `read`/`ls`/`grep`/`find`/`write`/`edit`/`delete`/`move`/`workspace-file.*` 写 **0 行**安全审计；只有失败/拒绝才记 `action.failed`/`action.denied`/`tool.local.*`/`workspace-file.*` denied/failed。不得再写 `action.allowed` + `action.executed` 双行；成功执行不写 `action.executed`；一次普通 ask 获批至多 `action.ask` + `action.approved` 两条决策事件，被拒至多 `action.ask` + `action.denied` 两条；高危/覆盖二次确认以同一 `actionId` 追加不计入上限；`business-proposal` 不写任何 `action.*`。
- 审计保留：`AUDIT_RETENTION_DAYS = 90`、`AUDIT_MAX_ROWS = 50_000`（沿用 `audit.ts:108-109`）；归档搬到 `<dataDir>/archive/audit-archive-YYYY-MM.db`，不静默删除；旧归档行不重写，但 `archive()` 打开旧月度库时必须按序 `CREATE TABLE IF NOT EXISTS` → 幂等 `ALTER TABLE audit ADD COLUMN risk/scope` → 新 `INSERT_SQL`。
- 审计迁移（§4.3）：旧 `proposal.created` 的 `payload_summary` 改写为 `legacy-proposal:<toolName>:<row.id 前 16 位>`（旧行 `payload_hash` 保持 NULL，不伪造 hash）；主库存量 `tool.read` 且 `resource='ontology.query'` 的 query 文本改写为 `legacy-ontology-query:<sha256(payload_summary) 前 16 位>`；旧 `action.allowed`/`action.executed` 不删不改；新 `ontology.query` 摘要只含 `querySha256` + 长度，不含 query 文本。
- `tool.local.*` 只写审计库（失败吞错），不再镜像 `logs/sparkii.log.jsonl`；`approval.session-granted`/`trust-dir.added`/`trust-dir.removed` 保留。
- 会话内容取值（§3.6/§4.2）：`SESSION_CONTENT_TTL_DAYS = 30`、`SESSION_TOOL_RESULT_MAX_BYTES = 256 * 1024`、`SESSION_BASH_COMMAND_MAX_BYTES = 64 * 1024`；`write`/`edit` toolCall arguments 去掉 `content`/`edits` 原文，只留 path + hash + bytes + lineCount/行范围 + `redacted:true` + note；`read`/`bash` toolResult 超 256 KiB 截断为头部 + `[truncated: totalBytes=..., sha256=...]`；`bash` command 超 64 KiB 截断并附 `{commandSha256, commandLength, truncated:true}`；超过 30 天的 `read`/`bash` 正文 TTL 为 `ttl-expired` 标记（保留合法 JSON 形状与 hash/bytes）。
- 内容策略只在写盘副本/回放副本/历史清扫上处理，不改变当轮模型可见消息；不修改 Pi session version 3 结构；只处理可识别字段，未知 entry/不可解析行原样保留，绝不因序列化失败把原始 `content`/`edits` 落盘。
- 历史迁移：启动后 8 秒空闲 `KnowledgeScrubber.sweep()` 异步清扫；打开历史会话文件前 `await` 同一路径锁的清扫（不设额外超时；失败记录 error-store/日志后继续读取，不抛错阻塞打开，下次启动重试）；清扫期间文件被追加时沿用 `assertUnchanged` 最多 5 次重读重试，仍变化则跳过本次文件并保留错误记录，绝不覆盖新追加行；迁移幂等。
- 恢复/回放（§4.2）：Pi `context` hook 只读规范化历史占位（write/edit 补 `note`，TTL bash 保证 `command` 为合成占位字符串，截断 read 保留截断标记文本），不改权限、不改当轮工具结果、不伪造旧正文；`getBranch()` 返回剥离副本以保护 compaction/branch summary 输入；`ToolCard`/`pi-timeline` 对引用化/TTL/截断显示摘要，不空白、不坏 JSON、不抛错。
- Pi hook 边界：只用 `context`（P2）与 `tool_execution_end`（P2 兜底 `tool.local.unaccounted`）；不注册 `tool_call`/`tool_result` 审批闸门；`ToolDefinition.annotations` 只作元数据/契约锚点，Main 的可信描述符仍是唯一决策来源。
- 阶段验证命令（仓库根执行）：单文件 `pnpm vitest run <path>`；核心包/桌面相关集按阶段表运行；类型检查 `pnpm --filter @sparkii/desktop typecheck`（覆盖 packages 的 tsconfig 引用）；全量 `pnpm test`（默认 forks pool，不使用 `--pool=threads`）。

---

## 文件结构（P1 + P2 新增与主要修改）

**新增（P1）**
- `apps/desktop/src/audit/audit-export.ts`：纯导出适配器（只下载传入的筛选 JSONL，不接触 `diagnostics`）。
- `apps/desktop/test/audit-p1-acceptance.test.ts`：P1-A1/A2/A3/A8 端到端回归（真实 `AuditStore` + router + Gate）。
- `packages/approval/test/audit-migration.test.ts`：主库 v2 迁移、幂等、旧归档追加列、旧数据改写断言。

**新增（P2）**
- `packages/agent-host/src/session-content-policy.ts`：`redactSessionEntryForPersistence(entry, now)`、`normalizeHistoryMessagesForProvider(messages)` 与三个常量（唯一内容策略纯函数）。
- `packages/agent-host/src/tool-annotations.ts`：`ToolAnnotations` 与 `withToolAnnotations()` 统一标注工具定义。
- `packages/agent-host/test/session-content-policy.test.ts`：纯函数单测（write/edit/read/bash/上限/TTL/幂等/未知 entry/context 规范化）。
- `packages/agent-host/test/tool-unaccounted-audit.test.ts`：`tool_execution_end` 未入 `execute` 调用的兜底事件判定。
- `apps/desktop/test/tool-annotations-contract.test.ts`：annotations 与 `DEFAULT_TOOL_DESCRIPTORS`/外部描述符一一对应且不改变 Main 决策。
- `apps/desktop/test/approval-p2-acceptance.test.tsx`：P2-A1/A2/A3/A4/A7 跨模块验收（磁盘零正文、重开投影、工具卡摘要、privacy redaction）。

**主要修改（P1）**
- `packages/approval/src/{audit,gate,executor,proposal}.ts`
- `apps/desktop/electron/main/security/{runtime-action-router,workspace-file-service,tool-audit}.ts`、`apps/desktop/electron/main/artifacts/pipeline-principal.ts`、`apps/desktop/electron/main/ontology-tools.ts`
- `apps/desktop/electron/main/{ipc,workflow}.ts`（仅 proposal 审计归属标记，不改执行语义）
- `apps/desktop/src/App.tsx`
- 测试修复：`packages/approval/test/gate.test.ts`、`apps/desktop/test/runtime-action-router.test.ts`、`apps/desktop/test/workspace-file-service.test.ts`、`apps/desktop/test/workspace-file-service.integration.test.ts`、`apps/desktop/test/tool-audit.test.ts`、`apps/desktop/test/ontology-tools.test.ts`、`apps/desktop/test/ipc.test.ts`、`apps/desktop/test/audit-view.test.tsx`、`apps/desktop/test/pipeline-principal.test.ts`

**主要修改（P2）**
- `packages/agent-host/src/{knowledge-redaction,knowledge-scrub-export?}`（只改 `knowledge-redaction.ts`，`knowledge-scrub.ts` 在 Main）、`packages/agent-host/src/{pi-sdk-runtime,coding-tools,workspace-tools,workspace-search-tools,memory-tools,tool-registry,pi-runtime-tools,tool-audit}.ts`
- `packages/ui/src/patterns/{ToolCard,pi-timeline}.tsx|ts`、新增 `packages/ui/src/patterns/tool-content-summary.ts`、`packages/ui/src/index.ts`
- `apps/desktop/electron/main/knowledge-scrub.ts`、`apps/desktop/electron/main/security/tool-audit.ts`、`apps/desktop/electron/main/ipc.ts`、`apps/desktop/src/workbench/ToolCard.tsx`
- 测试：`packages/agent-host/test/knowledge-redaction.test.ts`、`packages/agent-host/test/session-catalog.test.ts`、`apps/desktop/test/knowledge-scrub.test.ts`、`apps/desktop/test/tool-card.test.tsx`、`apps/desktop/test/pi-timeline.test.ts`、`apps/desktop/test/tool-audit.test.ts`、`apps/desktop/test/ipc.test.ts`

## P1 否定式验收断言 → 任务 → 测试映射

| 断言 | 任务 | 测试文件（关键断言） |
| --- | --- | --- |
| P1-A1 模型工具连续写 10 次工作区内文件新增 0 行审计、payload_summary 无正文；失败/拒绝才记 | Task 3, Task 8 | `apps/desktop/test/runtime-action-router.test.ts`（workspace write auditEvents=[]、失败仅 action.failed）；`apps/desktop/test/audit-p1-acceptance.test.ts`（P1-A1 真实 AuditStore 0 行 + 拒绝 1 行） |
| P1-A1b 渲染层 `workspaceFile` 成功读/写 10 次新增 0 行 allowed；拒绝/失败仍记 | Task 5, Task 8 | `apps/desktop/test/workspace-file-service.test.ts`（成功 0 审计、拒绝 failed）；`apps/desktop/test/workspace-file-service.integration.test.ts`；`apps/desktop/test/ipc.test.ts`（listChatSessions 0 allowed）；`apps/desktop/test/audit-p1-acceptance.test.ts`（P1-A1b） |
| P1-A2 无二次确认普通外部写获批决策事件至多 `action.ask`+`action.approved`、无 `action.executed`、Gate/executor 不为工具动作写 `proposal.*`；被拒 `action.ask`+`action.denied`；business-proposal 无 `action.*` | Task 3, Task 4, Task 8 | `apps/desktop/test/runtime-action-router.test.ts`（ask/approved/denied 计数与事件名）；`packages/approval/test/audit-proposal-ownership.test.ts`（caller 无 proposal.*，business 有元数据 proposal.*）；`apps/desktop/test/audit-p1-acceptance.test.ts`（P1-A2 真实 Gate+router） |
| P1-A3 `proposal.created`/`action.*` 的 `payload_summary` 不含命令/文件内容/导出参数/payload JSON | Task 4, Task 6, Task 8 | `packages/approval/test/gate.test.ts`（business payload 含 secret 时 created 仅 toolName/target）；`apps/desktop/test/runtime-action-router.test.ts`（action.* 无命令正文）；`apps/desktop/test/audit-p1-acceptance.test.ts`（全表扫描无 secret/正文） |
| P1-A4 本地守卫拒绝新增 1 行 `tool.local.denied`，`sparkii.log.jsonl` 不新增镜像行 | Task 6 | `apps/desktop/test/tool-audit.test.ts`（logger 从未调用、审计 1 行） |
| P1-A5 90 天/50,000 行搬 archive 不静默删；新归档事件无正文；旧归档历史行不重写 | Task 1, Task 2 | `packages/approval/test/audit-paging.test.ts`（保留策略原有断言 + `compactReadHistory()` 与 `archive()` 经新 `INSERT_SQL` 全通过）；`packages/approval/test/audit-migration.test.ts`（旧归档追加列 + 旧行原样 + 新行含 risk/scope；新归档无正文） |
| P1-A6 审计页筛选后导出仅含当前筛选行，不调用 `api.diagnostics()`、不夹带日志 | Task 7 | `apps/desktop/test/audit-export.test.ts`（导出 helper 只写传入 JSONL；App.tsx 无 `api.diagnostics()`）；`apps/desktop/test/audit-view.test.tsx`（筛选后导出只含匹配行、JSONL 剥离派生 agent 字段）；`apps/desktop/test/ipc.test.ts`（无分页 queryAudit 服务端应用 agent/eventType/result 筛选且返回 raw 行） |
| P1-A7 旧主库迁移加 risk/scope 幂等；旧 proposal.created 改 `legacy-proposal:<tool>:<id前16>` 且 hash NULL；ontology query 改 `legacy-ontology-query:<sha前16>` 幂等；旧归档追加不报 no such column | Task 1, Task 2 | `packages/approval/test/audit-migration.test.ts`（P1-A7 主库迁移/二次打开不变/旧行保留；旧归档追加列） |
| P1-A8 事件矩阵落地：工具动作无 Gate `proposal.*`；provenance 保留元数据无正文；`tool.read` ontology query 不写原文；`execution.blocked` 仅拒绝/失败 | Task 4, Task 5, Task 6, Task 8 | `apps/desktop/test/audit-p1-acceptance.test.ts`（P1-A8 扫描矩阵事件 + 无正文）；`apps/desktop/test/ipc.test.ts`（ontology.query 摘要无 SELECT 原文）；`packages/approval/test/audit-proposal-ownership.test.ts`；`apps/desktop/test/pipeline-principal.test.ts`（provenance 只有 path/bytes/sha256） |

## P2 否定式验收断言 → 任务 → 测试映射

| 断言 | 任务 | 测试文件（关键断言） |
| --- | --- | --- |
| P2-A1 write/edit 后 JSONL 无 `content`/`edits` 原文，只有 path+sha256+bytes/lineCount/行范围引用且 hash 与执行内容一致 | Task 9, Task 10, Task 14 | `packages/agent-host/test/session-content-policy.test.ts`（write/edit 引用结构与 hash 计算、多 part 截断、serialize-error）；`packages/agent-host/test/knowledge-redaction.test.ts`（真实 AgentSession 落盘零 content/edits 原文、磁盘 hash 匹配、onError）；`apps/desktop/test/approval-p2-acceptance.test.tsx` |
| P2-A2 read/bash 输出 >256 KiB 持久化不超过 256 KiB 带 `truncated/totalBytes/sha256`；bash 命令 >64 KiB 截断带 hash；30 天后 read/bash 内容 TTL 为 hash/bytes 标记 | Task 9, Task 10, Task 14 | `packages/agent-host/test/session-content-policy.test.ts`（const 值、截断上限、TTL 30 天边界）；`packages/agent-host/test/knowledge-redaction.test.ts`（落盘截断/命令上限）；`apps/desktop/test/knowledge-scrub.test.ts`（31 天 TTL、30 天保留、幂等） |
| P2-A3 31 天前会话清扫后 read/bash 命令/输出变 `ttl-expired`（保留结构/hash/bytes）；30 天内保留；已引用化/TTL 条目跳过 | Task 9, Task 13, Task 14 | `packages/agent-host/test/session-content-policy.test.ts`（TTL 边界）；`apps/desktop/test/knowledge-scrub.test.ts`（31 天 vs 30 天、二次 scrub changed=false） |
| P2-A4 历史 JSONL 迁移：write/edit 引用化、read/bash 截断/TTL、旧 approval custom 移除；未知/不可解析保留且不抛；文件被占用返回失败清单/error-store/不破坏原文件/原子与 fallback；打开会话前 await 路径锁但失败不阻塞、live 写入竞态不覆盖新行 | Task 13, Task 14 | `apps/desktop/test/knowledge-scrub.test.ts`（迁移、未知行、EPERM fallback、并发追加保留、bestEffort 失败不抛并登记 error、serialize-error error-store）；`apps/desktop/test/ipc.test.ts`（openChatSession live/dead 前清扫、ensureOpenSessionOwned 在 pool.acquire 前清扫且活跃会话不重扫）；`packages/agent-host/test/session-catalog.test.ts`（迁移后条目可读） |
| P2-A5 `ToolDefinition.annotations` 与 `DEFAULT_TOOL_DESCRIPTORS`/`externalToolDescriptors` 一一对应且方向一致；Main 决策仍只读描述符 | Task 11 | `apps/desktop/test/tool-annotations-contract.test.ts`（resolveToolDefinitions 真实 read/全部本地工具 + SDK 名 `report_export`/`document_read` + externalToolDescriptors 方向断言 + Main 描述符无 annotations 且 normalize/policy 不变） |
| P2-A6 未知/被阻断未入 execute 的调用 `tool_execution_end` 写 1 条 `tool.local.unaccounted`；已知工具错误不重复记（先判定后删 entered）；未注册 `tool_call`/`tool_result` | Task 12 | `packages/agent-host/test/tool-unaccounted-audit.test.ts`（事件判定 + handleToolExecutionEnd 先判定后删）；`apps/desktop/test/tool-audit.test.ts`（Main 写 `tool.local.unaccounted`）；`apps/desktop/test/approval-p2-acceptance.test.tsx`（源码级 hook 契约断言） |
| P2-A7 重开含引用化 write/edit、TTL bash、截断 read 的会话：投影/`session-catalog`/`pi-timeline`/`ToolCard` 不报错/不空白/坏 JSON；卡片显示引用/TTL/截断摘要；下一轮 provider 请求不失败；compaction/branch 输入无旧正文且不报错；`context` hook 补 note/合成 command 占位且不改权限/当轮结果 | Task 10, Task 13, Task 14 | `packages/agent-host/test/knowledge-redaction.test.ts`（重开会话投影、getBranch 无正文且不抛、context hook 下 provider 请求成功）；`apps/desktop/test/tool-card.test.tsx`（write/edit/bash TTL/truncated read 卡片摘要）；`apps/desktop/test/pi-timeline.test.ts`（历史条目规范化不崩溃）；`packages/agent-host/test/session-catalog.test.ts`；`apps/desktop/test/approval-p2-acceptance.test.tsx` |

---

## 会被打破的现有测试与改法（实施前先登记，随对应 Task 一并改）

| 测试文件 | 现有断言 | P1/P2 后行为 | 改法 |
| --- | --- | --- | --- |
| `packages/approval/test/gate.test.ts` | 第二个用例用 `executionMode:'caller'` 断言存在 `proposal.created` | 工具动作 Gate 不再写 `proposal.*` | 改成 business proposal（省略 `executionMode` 或 `auditMode:'business-proposal'`）验证仅元数据；另加用例断言 caller 无 `proposal.*` 且 `payloadHash` 仍在 Gate 内存态 |
| `apps/desktop/test/runtime-action-router.test.ts` | workspace write 期望 `['action.allowed','action.executed']`；ask/approved 及既有 action.allowed | 区内成功 0 行、成功无 executed、获批无 allowed | 改为 `auditEvents=[]`；外部写获批断言 `['action.ask','action.approved']`、拒绝 `['action.ask','action.denied']`；失败仅 `action.failed` |
| `apps/desktop/test/workspace-file-service.test.ts` | 首例断言成功读写各 1 条 allowed 审计 | 成功读写 0 条 allowed；仅 deny/failed 记 | 断言 `audits.length===0`；拒绝/失败用例保留且断言 failed |
| `apps/desktop/test/workspace-file-service.integration.test.ts` | `allows a normal in-workspace write/read and audits sessionId→projectPath` | workspace-file allowed 退役 | 断言 `audits.length===0`（成功），另用越界用例断言 denied/failed 审计存在 |
| `apps/desktop/test/tool-audit.test.ts` | 期望 `h.logEntries[0]` 镜像行 | `tool.local.*` 不再镜像日志 | 断言 `logger.log` 未被调用、`logEntries=[]`；新增 unaccounted 用例 |
| `apps/desktop/test/ontology-tools.test.ts` | `ontologyAuditSummary('ontology.query', ...)` 含 query 文本 | 新摘要只含 `querySha256`/`length` | 断言包含 `ontology.query` 与 `querySha256:`，`not.toContain('SELECT ?s')` |
| `apps/desktop/test/ipc.test.ts` | (1) `ontology.query` tool.read 行含 `SELECT ?s WHERE`；(2) `listChatSessions` 统计 `workspace-file.read` allowed 行；(3) bid import 回滚断言 `workspace-file.delete allowed`；(4) 其他 workspace-file read 统计；(5) `:7268` host shell 用例断言 `action.executed`；(6) `:9027-9030` caller-mode privacy race 在 `window==='audit'` 等 `action.allowed` 才 paused | (1) 摘要无 query 原文；(2) allowed 行恒 0；(3) 删除无 allowed 审计；(4) 成功读无 allowed 审计；(5) 成功执行无 `action.executed`；(6) 审批通过路径无 `action.allowed`，只写 `action.ask`/`action.approved` | (1) 断言含 `ontology.query`/`querySha256:` 且不含 `SELECT ?s WHERE`、不含 token；(2) `listCalls()` 为空、保留缓存/探测次数断言；(3) 用 `existsSync` 验证目录已删除并注明审计行退役；(4) 改为断言 0 行或只断言业务结果；(5) `:7268` 改断言存在 `{action:'action.allowed', ruleId:'shell.safe-command'}` 且无 `action.executed`；(6) `:9027` 改为在 `event.action==='action.approved'` 处 paused/release，并补充断言该次审批路径无 `action.allowed` |
| `apps/desktop/test/pipeline-principal.test.ts` | 断言 `audit:allowed` 顺序与 `workspace-file.writeBytes` | 产物 provenance 保留（spec 例外）且补 `bytes/sha256` 元数据 | 保留原断言，补 `JSON.parse(payloadSummary)` 含 `bytes`/`sha256` 且不含文件正文 |
| `packages/approval/test/invariants.test.ts` | 默认 proposal 的 `proposal.created` 恰 1 条 | 默认 business proposal 仍保留，无需改行为 | 保留；可补一条说明该测试走 business proposal |
| `apps/desktop/test/gate-expire.test.ts` | 默认 proposal 的 `proposal.created`/`proposal.cancelled` | 默认 business proposal 保留 | 无需改；若给 helper 加 executionMode:'caller' 则需同步改断言（本计划不改 helper，保持默认 business） |
| `apps/desktop/test/contract-export-approval.test.ts` | renderer/contract export 业务路径有 `proposal.created/approved/executed` | 业务路径保留且 `payload_summary` 仅元数据 | 保留断言；契约导出调用点必须显式标 `auditMode:'business-proposal'`（Task 4） |
| `packages/agent-host/test/knowledge-redaction.test.ts` | 现有知识正文剥离与 `getBranch` 断言 | 新增 write/edit/read/bash 策略 + 旧审批过滤；现有知识断言保持 | 不改旧断言；追加引用化/截断/TTL/重开/context hook 用例 |
| `apps/desktop/test/knowledge-scrub.test.ts` | 现有知识清扫/幂等/EPERM/竞态断言 | 清扫文本同时应用内容策略与旧审批移除 | 保留旧断言；追加历史迁移/TTL/bestEffort/幂等用例 |
| `apps/desktop/test/tool-card.test.tsx`、`apps/desktop/test/pi-timeline.test.ts` | 原 bash/write 摘要与运行状态 | 新增引用/TTL/截断摘要，原摘要保留兼容 | 追加 reference/ttl/truncated 断言，不改旧断言语义 |

## 建议提交顺序与阶段验证命令

| 阶段 | 任务 | 阶段验证命令 |
| --- | --- | --- |
| P1-A 审计事件/去冗余/迁移 | Task 1–6 | `pnpm vitest run packages/approval/test/audit.test.ts packages/approval/test/audit-paging.test.ts packages/approval/test/audit-migration.test.ts packages/approval/test/gate.test.ts packages/approval/test/audit-proposal-ownership.test.ts packages/approval/test/executor.test.ts apps/desktop/test/runtime-action-router.test.ts apps/desktop/test/workspace-file-service.test.ts apps/desktop/test/workspace-file-service.integration.test.ts apps/desktop/test/tool-audit.test.ts apps/desktop/test/ontology-tools.test.ts apps/desktop/test/pipeline-principal.test.ts apps/desktop/test/ipc.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| P1-B 审计导出/总验收 | Task 7–8 | `pnpm vitest run apps/desktop/test/audit-export.test.ts apps/desktop/test/audit-view.test.tsx apps/desktop/test/audit-query.test.ts apps/desktop/test/audit-p1-acceptance.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| P2-A 内容策略/回放/annotations | Task 9–11 | `pnpm vitest run packages/agent-host/test/session-content-policy.test.ts packages/agent-host/test/knowledge-redaction.test.ts apps/desktop/test/tool-card.test.tsx apps/desktop/test/pi-timeline.test.ts apps/desktop/test/tool-annotations-contract.test.ts apps/desktop/test/surface-normalize.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| P2-B 历史迁移/兜底审计/验收 | Task 12–14 | `pnpm vitest run packages/agent-host/test/tool-unaccounted-audit.test.ts packages/agent-host/test/session-catalog.test.ts apps/desktop/test/tool-audit.test.ts apps/desktop/test/knowledge-scrub.test.ts apps/desktop/test/ipc.test.ts apps/desktop/test/approval-p2-acceptance.test.tsx`；`pnpm --filter @sparkii/desktop typecheck` |
| 全量 | 全部 | `pnpm test`（root vitest 全量，forks pool）；`pnpm --filter @sparkii/desktop typecheck`；若全量慢，先跑本表相关集再跑全量 |

---

## Task 1: Audit schema v2 与主库迁移（`risk`/`scope` + `2026-12-24-audit-v2`）

**Files:**
- Modify: `packages/approval/src/audit.ts:6-41`（`AuditEvent`/`AuditRow` 增 `risk`/`scope`）、`:61-81`（`AUDIT_TABLE_SQL` 新列）、`:216-230`（`mapRow`）、`:232-289`（构造函数+列迁移+`audit_migrations`）、`:480-511`（`INSERT_SQL`/`insertParams`）、`:513-536`（`append` 写入）、`:776-852`（`archive()` 插入参数补 `risk`/`scope`）、`:863-905`（`compactReadHistory()` 直接使用 `INSERT_SQL` 的 `insert.run` 补 `risk:null, scope:null`）
- Create: `packages/approval/test/audit-migration.test.ts`
- Test: `packages/approval/test/audit.test.ts`

**Interfaces:**
- Consumes: 现有 `AuditStore.append/query/exportJsonl`、`audit_migrations(name, applied_at)`、`AUDIT_TABLE_SQL`、`fingerprint()`。
- Produces:
  - `AuditEvent.risk?: 'read' | 'write' | 'high-risk' | string`、`AuditEvent.scope?: 'workspace' | 'trusted' | 'input' | 'scratch' | 'external' | 'high-risk' | 'system' | 'plugin' | string`
  - `export function ensureAuditV2Columns(db: Database.Database): void`（幂等补齐 `risk TEXT`/`scope TEXT`；主库与归档库共用）
  - `AUDIT_V2_MIGRATION = '2026-12-24-audit-v2'`
  - `AuditStore` 构造时自动执行 v2 数据迁移，二次打开不再改写。

- [ ] **Step 1: 写失败测试（迁移 + 字段往返）**

```ts
// packages/approval/test/audit-migration.test.ts
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditStore, ensureAuditV2Columns } from '../src/audit.js';

const stores: AuditStore[] = [];
const dirs: string[] = [];
afterEach(() => {
  stores.splice(0).forEach((s) => s.close());
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'audit-migration-'));
  dirs.push(dir);
  return join(dir, 'audit.db');
}

const OLD_SCHEMA = `CREATE TABLE audit (
  id TEXT PRIMARY KEY, ts INTEGER, actor TEXT, action TEXT,
  resource TEXT, payload_summary TEXT, decision TEXT, model_route TEXT,
  session_id TEXT, task_id TEXT, action_id TEXT, rule_id TEXT,
  capability TEXT, payload_hash TEXT, platform TEXT, sandbox_version TEXT,
  event_count INTEGER NOT NULL DEFAULT 1, first_ts INTEGER, coalesce_key TEXT)`;

describe('audit v2 schema migration', () => {
  it('adds risk/scope columns and rewrites legacy proposal.created / ontology query rows idempotently', async () => {
    const file = tempDbPath();
    const db = new Database(file);
    db.exec(OLD_SCHEMA);
    const insert = db.prepare(`INSERT INTO audit
      (id, ts, actor, action, resource, payload_summary, decision, payload_hash, event_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`);
    insert.run('row-proposal-0001-abcdef', 1_700_000_000_000, 'agent', 'proposal.created', 'bash',
      '{"command":"echo SECRET_TOKEN_123456","content":"TOP-SECRET-BODY"}', null, null);
    insert.run('row-onto-0001-abcdef', 1_700_000_000_001, 'agent', 'tool.read', 'ontology.query',
      'ontology.query SELECT ?s WHERE { ?s ?p ?o }', null, 'hash-old-onto');
    insert.run('row-allowed-0001-abcdef', 1_700_000_000_002, 'agent', 'action.allowed', 'write',
      'workspace.crud: 工作区内', null, 'hash-old-allowed');
    insert.run('row-executed-0001-abcdef', 1_700_000_000_003, 'agent', 'action.executed', 'write',
      '', null, 'hash-old-executed');
    db.close();

    const store = new AuditStore(file);
    stores.push(store);

    const cols = (store as unknown as { db: Database.Database }).db.prepare('PRAGMA table_info(audit)').all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toEqual(expect.arrayContaining(['risk', 'scope']));

    const created = (await store.query({ action: 'proposal.created' }))[0]!;
    expect(created.id).toBe('row-proposal-0001-abcdef');
    expect(created.payloadHash).toBeUndefined();
    expect(created.payloadSummary).toBe('legacy-proposal:bash:row-proposal-000');
    expect(String(created.payloadSummary)).not.toContain('SECRET_TOKEN');
    expect(created.ts).toBe(1_700_000_000_000);

    const onto = (await store.query({ action: 'tool.read' }))[0]!;
    const expectedHash = createHash('sha256')
      .update('ontology.query SELECT ?s WHERE { ?s ?p ?o }')
      .digest('hex').slice(0, 16);
    expect(onto.payloadSummary).toBe(`legacy-ontology-query:${expectedHash}`);
    expect(String(onto.payloadSummary)).not.toContain('SELECT');
    expect(onto.payloadHash).toBe('hash-old-onto');

    // 旧 allowed/executed 不删不改。
    expect(await store.count({ action: 'action.allowed' })).toBe(1);
    expect(await store.count({ action: 'action.executed' })).toBe(1);
    expect((await store.query({ action: 'action.allowed' }))[0]!.payloadSummary).toBe('workspace.crud: 工作区内');
    const marker = (store as unknown as { db: Database.Database }).db
      .prepare('SELECT name FROM audit_migrations WHERE name = ?').get('2026-12-24-audit-v2');
    expect(marker).toBeTruthy();

    // 二次打开幂等：不再改写、不抛错。
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = new AuditStore(file);
    stores.push(reopened);
    expect((await reopened.query({ action: 'proposal.created' }))[0]!.payloadSummary).toBe('legacy-proposal:bash:row-proposal-000');
    expect((await reopened.query({ action: 'tool.read' }))[0]!.payloadSummary).toBe(`legacy-ontology-query:${expectedHash}`);
    expect((await reopened.query({ action: 'proposal.created' }))[0]!.payloadHash).toBeUndefined();
  });

  it('round-trips risk/scope through append, query and exportJsonl', async () => {
    const store = new AuditStore(tempDbPath());
    stores.push(store);
    await store.append({
      actor: 'agent', action: 'action.ask', resource: 'write', decision: 'allowed',
      payloadSummary: 'platform.external-write: 写入未授权外部目录需要确认',
      risk: 'write', scope: 'external', ruleId: 'platform.external-write',
    });
    const rows = await store.query({ action: 'action.ask' });
    expect(rows[0]).toMatchObject({ risk: 'write', scope: 'external' });
    const exported = JSON.parse((await store.exportJsonl()).trim().split('\n')[0]!);
    expect(exported).toMatchObject({ risk: 'write', scope: 'external' });
  });

  it('ensureAuditV2Columns is idempotent on an archive db created with the old 19-column schema', () => {
    const db = new Database(':memory:');
    db.exec(OLD_SCHEMA);
    ensureAuditV2Columns(db);
    ensureAuditV2Columns(db);
    const cols = db.prepare('PRAGMA table_info(audit)').all() as Array<{ name: string }>;
    expect(cols.filter((c) => c.name === 'risk')).toHaveLength(1);
    expect(cols.filter((c) => c.name === 'scope')).toHaveLength(1);
    db.close();
  });
});
```

```ts
// 追加到 packages/approval/test/audit.test.ts 末尾（import 保持现有）
  it('persists risk/scope as camelCase export fields and keeps legacy nulls absent', async () => {
    const s = new AuditStore(join(mkdtempSync(join(tmpdir(), 'audit-v2-')), 'a.db'));
    stores.push(s);
    const ev = await s.append({
      actor: 'agent', action: 'action.denied', resource: 'write',
      decision: 'denied', risk: 'write', scope: 'external',
    });
    expect(ev.risk).toBe('write');
    expect(ev.scope).toBe('external');
    const parsed = JSON.parse((await s.exportJsonl()).trim());
    expect(parsed.risk).toBe('write');
    expect(parsed.scope).toBe('external');
  });
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/approval/test/audit-migration.test.ts packages/approval/test/audit.test.ts -t "audit v2 schema migration|persists risk/scope"`
Expected: FAIL，`ensureAuditV2Columns is not a function`，且旧表查询无 `risk`/`scope` 字段。

- [ ] **Step 3: 实现 schema、列迁移与 v2 数据迁移**

```ts
// packages/approval/src/audit.ts（顶部 imports 增加类型）
import type { ResourceScope, SecurityRisk } from './security/types.js';

// AuditEvent 内新增（放在 payloadHash 之后）
  risk?: SecurityRisk | string;
  scope?: ResourceScope | string;

// AuditRow 内新增
  risk: string | null;
  scope: string | null;

// AUDIT_TABLE_SQL 的 audit 末尾列改为：
      capability TEXT, payload_hash TEXT, platform TEXT, sandbox_version TEXT,
      risk TEXT, scope TEXT,
      event_count INTEGER NOT NULL DEFAULT 1, first_ts INTEGER, coalesce_key TEXT);

// 新增迁移名与列补齐 helper
export const AUDIT_V2_MIGRATION = '2026-12-24-audit-v2';
export function ensureAuditV2Columns(db: Database.Database): void {
  const cols = db.prepare('PRAGMA table_info(audit)').all() as Array<{ name: string }>;
  for (const column of ['risk', 'scope']) {
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE audit ADD COLUMN ${column} TEXT`);
    }
  }
}

// mapRow 返回对象新增
    risk: r.risk ?? undefined,
    scope: r.scope ?? undefined,

// INSERT_SQL 改为：
  private static readonly INSERT_SQL = `INSERT INTO audit (
      id, ts, actor, action, resource, payload_summary, decision, model_route,
      session_id, task_id, action_id, rule_id, capability, payload_hash,
      platform, sandbox_version, risk, scope, event_count, first_ts, coalesce_key
    ) VALUES (
      @id, @ts, @actor, @action, @resource, @payloadSummary, @decision, @modelRoute,
      @sessionId, @taskId, @actionId, @ruleId, @capability, @payloadHash,
      @platform, @sandboxVersion, @risk, @scope, @eventCount, @firstTs, @coalesceKey
    )`;

// insertParams 返回对象新增
      risk: full.risk ?? null,
      scope: full.scope ?? null,

// 直接使用 INSERT_SQL 的两个调用方必须同步补齐命名参数（否则 better-sqlite3 抛 Missing named parameter "risk"）：
// (a) archive() 内 insert.run 改为完整对象：
            insert.run({
              id: row.id, ts: row.ts, actor: row.actor, action: row.action,
              resource: row.resource, payloadSummary: row.payload_summary,
              decision: row.decision, modelRoute: row.model_route, sessionId: row.session_id,
              taskId: row.task_id, actionId: row.action_id, ruleId: row.rule_id,
              capability: row.capability, payloadHash: row.payload_hash,
              platform: row.platform, sandboxVersion: row.sandbox_version,
              risk: row.risk ?? null, scope: row.scope ?? null,
              eventCount: row.event_count ?? 1, firstTs: row.first_ts, coalesceKey: row.coalesce_key,
            });
// (b) compactReadHistory() 内 insert.run 改为完整对象：
        insert.run({
          id: randomUUID(), ts: group.lastTs, firstTs: group.firstTs, eventCount: group.n,
          actor: group.actor, action: group.action, resource: group.resource,
          payloadSummary: `${group.action} × ${group.n}（${group.day}，按会话与文件聚合）`,
          decision: 'allowed', modelRoute: null, sessionId: group.sessionId,
          taskId: null, actionId: null, ruleId: null, capability: null, payloadHash: null,
          platform: null, sandboxVersion: null, risk: null, scope: null,
          coalesceKey: auditCoalesceKey({
            ts: group.lastTs, action: group.action, sessionId: group.sessionId ?? undefined, resource: group.resource ?? undefined,
          }),
        });

// 构造函数：在原有列补齐循环之后、建 audit_migrations 之前调用 ensureAuditV2Columns(this.db)
    ensureAuditV2Columns(this.db);
    this.db.exec(`CREATE TABLE IF NOT EXISTS audit_migrations (
      name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`);
    this.applyAuditV2Migration();

// 在 migrationApplied/markMigration 之后新增私有方法
  private applyAuditV2Migration(): void {
    if (this.migrationApplied(AUDIT_V2_MIGRATION)) return;
    const run = this.db.transaction(() => {
      const proposalRows = this.db.prepare(
        "SELECT id, resource, payload_summary FROM audit WHERE action = 'proposal.created'",
      ).all() as Array<{ id: string; resource: string | null; payload_summary: string | null }>;
      const updateSummary = this.db.prepare('UPDATE audit SET payload_summary = ? WHERE id = ?');
      for (const row of proposalRows) {
        const summary = `legacy-proposal:${row.resource ?? 'unknown'}:${row.id.slice(0, 16)}`;
        if (row.payload_summary !== summary) updateSummary.run(summary, row.id);
      }
      const ontologyRows = this.db.prepare(
        "SELECT id, payload_summary FROM audit WHERE action = 'tool.read' AND resource = 'ontology.query' AND payload_summary IS NOT NULL",
      ).all() as Array<{ id: string; payload_summary: string }>;
      for (const row of ontologyRows) {
        if (row.payload_summary.startsWith('legacy-ontology-query:')) continue;
        updateSummary.run(`legacy-ontology-query:${fingerprint(row.payload_summary).slice(0, 16)}`, row.id);
      }
      this.markMigration(AUDIT_V2_MIGRATION);
    });
    run();
    this.facetCache = null;
  }
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/approval/test/audit-migration.test.ts packages/approval/test/audit.test.ts packages/approval/test/audit-paging.test.ts`
Expected: PASS（`compactReadHistory()` 与 `archive()` 均不再因 `INSERT_SQL` 新命名参数报错；所有原有 `AuditEvent` 测试不因新增可选字段失败）。

- [ ] **Step 5: 提交**

```bash
git add packages/approval/src/audit.ts packages/approval/test/audit-migration.test.ts packages/approval/test/audit.test.ts
git commit -m "feat(audit): add risk/scope columns and v2 legacy audit migration"
```

---

## Task 2: 归档库追加兼容（旧月度库补列、不改写旧行）

**Files:**
- Modify: `packages/approval/src/audit.ts:776-852`（`archive()` 打开归档库时调用 `ensureAuditV2Columns`；`risk`/`scope` 插入参数已在 Task 1 补齐，本任务只加旧归档库补列逻辑）
- Test: `packages/approval/test/audit-migration.test.ts`（追加归档测试）、`packages/approval/test/audit-paging.test.ts`（保留既有保留策略测试）

**Interfaces:**
- Consumes: Task 1 的 `ensureAuditV2Columns`、`AuditStore.INSERT_SQL`（已含 risk/scope）、`AuditRow.risk/scope`。
- Produces: `archive()` 对旧 19 列归档库执行 `CREATE TABLE IF NOT EXISTS` → `ensureAuditV2Columns` → `INSERT_SQL`；旧归档行保持原值/原摘要。

- [ ] **Step 1: 写失败测试（旧归档库缺列时追加不报错）**

```ts
// 追加到 packages/approval/test/audit-migration.test.ts（文件顶部 imports 增加 existsSync/mkdirSync）
import { existsSync, mkdirSync } from 'node:fs';

describe('audit archive compatibility', () => {
  it('creates risk/scope columns in new archive files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-archive-new-'));
    dirs.push(dir);
    const store = new AuditStore(join(dir, 'audit.db'));
    stores.push(store);
    const now = new Date(2027, 5, 15, 12, 0, 0).getTime();
    const db = (store as unknown as { db: Database.Database }).db;
    const insert = db.prepare(`INSERT INTO audit
      (id, ts, actor, action, resource, payload_summary, decision, risk, scope, event_count)
      VALUES (?, ?, 'agent', ?, ?, ?, ?, ?, ?, 1)`);
    insert.run('keep', now - 1000, 'action.ask', 'write', 'ask', null, 'write', 'external');
    insert.run('move', now - 2000, 'action.approved', 'write', 'approved', 'approved', 'write', 'external');
    const result = await store.archive({ maxRows: 1, retentionDays: 90, now });
    expect(result.files).toHaveLength(1);
    const archiveDb = new Database(result.files[0]!);
    const cols = archiveDb.prepare('PRAGMA table_info(audit)').all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toEqual(expect.arrayContaining(['risk', 'scope']));
    const moved = archiveDb.prepare("SELECT risk, scope FROM audit WHERE id = 'move'").get() as { risk: string | null; scope: string | null };
    expect(moved).toEqual({ risk: 'write', scope: 'external' });
    archiveDb.close();
  });

  it('appends new rows to an old archive database by adding risk/scope columns without rewriting old rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-archive-old-'));
    dirs.push(dir);
    const store = new AuditStore(join(dir, 'audit.db'));
    stores.push(store);
    const now = new Date(2027, 5, 15, 12, 0, 0).getTime();
    const targetTs = new Date(2027, 2, 15, 12, 0, 0).getTime();
    const monthKey = '2027-03';
    const archiveDir = join(dir, 'archive-old');
    mkdirSync(archiveDir, { recursive: true });
    const oldArchiveFile = join(archiveDir, `audit-archive-${monthKey}.db`);
    const oldDb = new Database(oldArchiveFile);
    oldDb.exec(OLD_SCHEMA);
    oldDb.prepare(`INSERT INTO audit (id, ts, actor, action, resource, payload_summary, decision, event_count)
      VALUES ('legacy-row', ?, 'agent', 'proposal.created', 'bash', '{"command":"OLD_SECRET"}', NULL, 1)`)
      .run(targetTs + 10);
    oldDb.close();
    const db = (store as unknown as { db: Database.Database }).db;
    const insert = db.prepare(`INSERT INTO audit
      (id, ts, actor, action, resource, payload_summary, decision, event_count)
      VALUES (?, ?, 'agent', ?, ?, ?, ?, 1)`);
    insert.run('keep-1', now - 1000, 'action.ask', 'write', 'x', null);
    insert.run('keep-2', now - 2000, 'action.approved', 'write', 'x', 'approved');
    insert.run('to-old-archive', targetTs + 20, 'action.denied', 'write', 'x', 'denied');
    const result = await store.archive({ maxRows: 2, retentionDays: 90, now, archiveDir });
    expect(result.files).toContain(oldArchiveFile);
    const reopenedOld = new Database(oldArchiveFile);
    expect(reopenedOld.prepare('PRAGMA table_info(audit)').all()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'risk' }),
      expect.objectContaining({ name: 'scope' }),
    ]));
    const oldRow = reopenedOld.prepare("SELECT payload_summary FROM audit WHERE id = 'legacy-row'").get() as { payload_summary: string };
    expect(oldRow.payload_summary).toBe('{"command":"OLD_SECRET"}');
    const inserted = reopenedOld.prepare("SELECT action, risk, scope FROM audit WHERE id = 'to-old-archive'").get() as { action: string; risk: string | null; scope: string | null };
    expect(inserted).toEqual({ action: 'action.denied', risk: null, scope: null });
    reopenedOld.close();
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/approval/test/audit-migration.test.ts -t "appends new rows to an old archive database"`
Expected: FAIL，`no such column: risk`（旧 `INSERT_SQL` 或归档库缺列）或文件未补列。

- [ ] **Step 3: 实现旧归档库补列（插入参数已在 Task 1 同步）**

```ts
// packages/approval/src/audit.ts archive() 内，打开 archive 后按顺序执行：
      const archive = new Database(file);
      try {
        archive.pragma('secure_delete = ON');
        archive.exec(AUDIT_TABLE_SQL);
        ensureAuditV2Columns(archive); // 旧 19 列归档库在此幂等补 risk/scope，再 prepare INSERT_SQL
        archive.exec(AUDIT_INDEX_SQL);
        const insert = archive.prepare(AuditStore.INSERT_SQL);
        archive.transaction(() => {
          for (const row of bucket) {
            insert.run({
              id: row.id, ts: row.ts, actor: row.actor, action: row.action,
              resource: row.resource, payloadSummary: row.payload_summary,
              decision: row.decision, modelRoute: row.model_route, sessionId: row.session_id,
              taskId: row.task_id, actionId: row.action_id, ruleId: row.rule_id,
              capability: row.capability, payloadHash: row.payload_hash,
              platform: row.platform, sandboxVersion: row.sandbox_version,
              risk: row.risk ?? null, scope: row.scope ?? null,
              eventCount: row.event_count ?? 1, firstTs: row.first_ts, coalesceKey: row.coalesce_key,
            });
          }
        })();
      } finally {
        archive.close();
      }
```

- [ ] **Step 4: 运行归档与迁移测试**

Run: `pnpm vitest run packages/approval/test/audit-migration.test.ts packages/approval/test/audit-paging.test.ts`
Expected: PASS；新归档库含 `risk`/`scope`，旧归档行原摘要不变，新追加行 `action=action.denied`。

- [ ] **Step 5: 提交**

```bash
git add packages/approval/src/audit.ts packages/approval/test/audit-migration.test.ts
git commit -m "fix(audit): migrate archive columns before appending archived rows"
```

---

## Task 3: RuntimeActionRouter 审计分层（区内零行、无双行、无 executed、带 risk/scope）

**Files:**
- Modify: `apps/desktop/electron/main/security/runtime-action-router.ts:14-33`（`AuditSink` 类型加 risk/scope）、`:119-147`（`auditDecision` 填 risk/scope）、`:147-232`（settle 分支只写决策事件）、`:400-455`（allow 分支写 allowed 条件、移除 executed、失败 best-effort）
- Test: `apps/desktop/test/runtime-action-router.test.ts:190-460`、`apps/desktop/test/ipc.test.ts:7268,9020-9065`

**Interfaces:**
- Consumes: `SecurityAction.resources[].scope/highRiskReason`、`PolicyOutcome.risk/ruleId`、`ExecutionAuthorization`。
- Produces:
  - `auditScopeOf(action: SecurityAction): string`（内部纯函数，导出可选不要求）
  - `ZERO_AUDIT_ALLOW_RULES = new Set(['workspace.read', 'workspace.crud', 'trusted.read', 'trusted.crud', 'task-grant'])`
  - Router 事件规则：`action.ask`/`action.approved`/`action.denied`/`action.failed` 带 `risk`/`scope`；allow 仅在非零审计规则且无 `approval` 时写一条 `action.allowed`；永不写 `action.executed`。

- [ ] **Step 1: 写失败测试（更新现有断言并补充计数）**

```ts
// apps/desktop/test/runtime-action-router.test.ts 中修改 workspace CRUD 用例断言
    expect(h.auditEvents).toEqual([]);
```

```ts
// apps/desktop/test/ipc.test.ts 两处现有断言同步修：
// (1) host shell 用例（约 :7268）：
    expect(auditEvents).toContainEqual(expect.objectContaining({ action: 'action.allowed', ruleId: 'shell.safe-command' }));
    expect(auditEvents.some((event) => event.action === 'action.executed')).toBe(false);

// (2) caller-mode workspace privacy race（约 :9020-9065）：audit 窗口改为在 action.approved 处暂停
      } else {
        const append = h.audit.append.getMockImplementation()!;
        h.audit.append.mockImplementation(async (event: any) => {
          if (event.action === 'action.approved') {
            paused = true;
            await release.promise;
          }
          return append(event);
        });
      }
// 并在该用例结尾补充：
      expect(h.audit.append.mock.calls.some(([event]) => event.action === 'action.allowed')).toBe(false);
```

```ts
// 追加到 apps/desktop/test/runtime-action-router.test.ts 的 ask mode 区
  it('records ask + approved only for an approved external write (no allowed/executed double rows)', async () => {
    const out = await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }), 's1');
    expect(out.status).toBe('executed');
    expect(h.auditEvents.map((e) => e.action)).toEqual(['action.ask', 'action.approved']);
    expect(h.auditEvents.every((e) => e.risk === 'write' && e.scope === 'external')).toBe(true);
    expect(h.auditEvents.some((e) => e.action === 'action.executed' || e.action === 'action.allowed')).toBe(false);
  });

  it('records ask + denied only when the user rejects an external write', async () => {
    h = await harness({ approval: { choice: 'deny', proposalId: 'p1' } });
    const out = await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }), 's1');
    expect(out.status).toBe('denied');
    expect(h.auditEvents.map((e) => e.action)).toEqual(['action.ask', 'action.denied']);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it('keeps a single action.allowed row for external read and safe shell without action.executed', async () => {
    await h.router.route(write({ path: 'C:/outside/a.txt', content: 'x' }, 'read'), 's1');
    expect(h.auditEvents.map((e) => e.action)).toEqual(['action.allowed']);
    expect(h.auditEvents[0]).toMatchObject({ risk: 'read', scope: 'external' });
    h.auditEvents.length = 0;
    await h.router.route(bash('r-shell', 'node --version'), 's1');
    expect(h.auditEvents.map((e) => e.action)).toEqual(['action.allowed']);
    expect(h.auditEvents[0]).toMatchObject({ risk: 'read', scope: 'system' });
  });

  it('records only action.failed when a workspace write fails after execution', async () => {
    h.execute.mockRejectedValueOnce(new Error('disk full'));
    const out = await h.router.route(write({ path: 'C:/ws/a.txt', content: 'x' }), 's1');
    expect(out.status).toBe('failed');
    expect(h.auditEvents.map((e) => e.action)).toEqual(['action.failed']);
    expect(h.auditEvents[0]).toMatchObject({ risk: 'write', scope: 'workspace', decision: 'failed' });
  });
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/runtime-action-router.test.ts`
Expected: FAIL：workspace write 仍产生 `action.allowed`/`action.executed`，external write 产生 4 条事件，失败用例产生 `action.allowed`+`action.failed`。

- [ ] **Step 3: 实现 router 分层审计**

```ts
// apps/desktop/electron/main/security/runtime-action-router.ts AuditSink 类型增加
    risk?: string;
    scope?: string;

// 在 denied() 之前新增常量与纯函数
const ZERO_AUDIT_ALLOW_RULES = new Set([
  'workspace.read',
  'workspace.crud',
  'trusted.read',
  'trusted.crud',
  'task-grant',
]);

function auditScopeOf(action: SecurityAction): string {
  if (action.resources.some((resource) => resource.highRiskReason !== undefined || resource.scope === 'high-risk')) {
    return 'high-risk';
  }
  const scopes = action.resources.map((resource) => resource.scope);
  if (scopes.includes('external')) return 'external';
  if (scopes.includes('trusted')) return 'trusted';
  if (scopes.includes('workspace')) return 'workspace';
  if (scopes.includes('input')) return 'input';
  if (scopes.includes('scratch')) return 'scratch';
  if (scopes.includes('plugin')) return 'plugin';
  if (scopes.includes('critical')) return 'system';
  return 'system';
}

function sanitizeFailureReason(message: string): string {
  return message.replace(/[\r\n]+/g, ' ').slice(0, 200);
}

// auditDecision 内 payload/append 修改
  const auditDecision = async (
    action: SecurityAction,
    event: string,
    detail: string,
    ruleId: string,
    decision?: string,
    outcomeRisk?: PolicyOutcome['risk'],
  ): Promise<void> => {
    const payloadSummary = action.shellMeta
      ? JSON.stringify({ ruleId, reason: detail, ...action.shellMeta })
      : detail;
    await options.audit.append({
      actor: actor(),
      action: event,
      resource: action.toolName,
      payloadSummary,
      sessionId: action.sessionId,
      taskId: action.taskId,
      actionId: action.id,
      ruleId,
      capability: action.capability,
      payloadHash: action.payloadHash,
      platform: options.platformName,
      sandboxVersion: options.sandboxVersion,
      risk: outcomeRisk ?? action.risk,
      scope: auditScopeOf(action),
      ...(decision ? { decision } : {}),
    });
  };

// auditDenial 保持签名；action.denied 已带 decision='denied'

// settleApproval 中 action.approved 调用传入 outcome.risk：
      await auditDecision(action, 'action.approved', `${outcome.ruleId}: approved`, outcome.ruleId, 'approved', outcome.risk);

// route() allow 分支：在 target revalidate 后替换原 action.allowed + execute 段
      const shouldRecordAllowed = approval === undefined && !ZERO_AUDIT_ALLOW_RULES.has(outcome.ruleId);
      if (shouldRecordAllowed) {
        try {
          await auditDecision(action, 'action.allowed',
            `${outcome.ruleId}: ${outcome.reason}`, outcome.ruleId, undefined, outcome.risk);
        } catch (error) {
          try { assertTask(); } catch { return taskRevoked(outcome); }
          await auditDenial(action, 'action.denied',
            `allow audit failed: ${error instanceof Error ? error.message : String(error)}`,
            'audit.failed', 'denied');
          return denied(request.requestId, outcome, 'AUDIT_FAILED',
            'Allow decision could not be audited');
        }
      }
      try { assertTask(); } catch { return taskRevoked(outcome); }
      let executionAction = action;
      if (approval) {
        let canonical: SecurityAction | null = null;
        try {
          canonical = options.validateApproval(action, approval);
        } catch {
          canonical = null;
        }
        if (!canonical) {
          await auditDenial(action, 'action.denied',
            'approval was invalidated before execution', 'approval.invalidated', 'denied');
          return denied(request.requestId, outcome, 'APPROVAL_INVALIDATED',
            'Approval was invalidated before execution');
        }
        executionAction = canonical;
      }
      const requiresHighRiskAuth = executionAction.resources.some(
        (resource) => resource.highRiskReason !== undefined || resource.scope === 'high-risk',
      ) || executionAction.risk === 'high-risk';
      const authorization: ExecutionAuthorization = {
        approvedHighRisk: requiresHighRiskAuth && approval !== undefined && approval.choice !== 'deny',
        actionId: executionAction.id,
        approvedPayloadHash: executionAction.payloadHash,
      };
      try {
        const execution = await options.execute(executionAction, grant, authorization);
        return {
          requestId: request.requestId,
          status: 'executed',
          decision: outcome,
          result: execution.result,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        try {
          await auditDecision(
            executionAction,
            'action.failed',
            JSON.stringify({ ruleId: 'action.execution-failed', reason: sanitizeFailureReason(message) }),
            'action.execution-failed',
            'failed',
            outcome.risk,
          );
        } catch {
          // 失败路径审计 best effort：不改变已返回的 failed 结果。
        }
        return {
          requestId: request.requestId,
          status: 'failed',
          decision: outcome,
          error: { code: 'ACTION_EXECUTION_FAILED', message },
        };
      }
```

- [ ] **Step 4: 运行 router 测试**

Run: `pnpm vitest run apps/desktop/test/runtime-action-router.test.ts apps/desktop/test/approval-p0-acceptance.test.ts apps/desktop/test/ipc.test.ts -t "host shell|caller-mode workspace execution|shell"`
Expected: PASS；P0 验收测试的 ask/approval 断言不受影响（其 audit sink 是 no-op，只检查 asks/executed）；ipc 两项断言改用 `action.allowed`/`action.approved` 后通过。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/runtime-action-router.ts apps/desktop/test/runtime-action-router.test.ts apps/desktop/test/ipc.test.ts
git commit -m "feat(audit): layer router action events with zero-row CRUD and no executed rows"
```

---

## Task 4: ApprovalGate / ConnectorExecutor 退役工具动作 `proposal.*`（业务 proposal 仅元数据）

**Files:**
- Modify: `packages/approval/src/proposal.ts:9-38`（`ProposalRequest`/`Proposal` 加 `auditMode?: ConnectorAuditMode`，直接复用 P0 契约类型）、`:79-102`（`createProposal` 透传 + 导出 `isBusinessAuditedProposal`）
- Modify: `packages/approval/src/gate.ts:52-104,125-205`（submit/decide/expire/cancel/abort 仅对 business proposal 写 `proposal.*`）
- Modify: `packages/approval/src/executor.ts:1-38`（engine-action/caller 不写 `proposal.executed`/`proposal.failed`/`execution.blocked`）
- Modify: `apps/desktop/electron/main/ipc.ts:299-331`（保持匹配）、`:640-670`（requestApproval 标 engine-action）、`:800-811`（`handleMemoryToolAction` 的 `propose` 桥标 engine-action）、`:862-872`（真实 `bindProposalRequests` 的 `slot.supervisor.onProposal` → `broker.route` 标 engine-action）、`:4218-4228`（requestExportReport 标 business-proposal）、`:5713-5730`（合同导出业务路径标 business-proposal）
- Modify: `apps/desktop/electron/main/workflow.ts:520-530`（workflow `runTool` tool step 标 engine-action）、`:694`（workflow runtime `slot.supervisor.onProposal` → `broker.route` 标 engine-action）、`:876-885`（workflow human step 标 business-proposal）
- Test: `packages/approval/test/gate.test.ts`、`apps/desktop/test/gate-expire.test.ts`、新建 `packages/approval/test/audit-proposal-ownership.test.ts`、新建 `apps/desktop/test/proposal-audit-bridge.test.ts`

**Interfaces:**
- Consumes: `Proposal.executionMode`、`Proposal.auditMode`、`Gate.submit/decide/expire/cancelSession`、`ConnectorExecutor.execute`。
- Produces:
  - 复用 P0 `packages/approval/src/security/connector-contract.ts` 已导出的 `ConnectorAuditMode`（`import type { ConnectorAuditMode } from './security/connector-contract.js'`；不另起与 P0 重名的 `ProposalAuditMode` 类型）
  - `ProposalRequest.auditMode?: ConnectorAuditMode`、`Proposal.auditMode?: ConnectorAuditMode`
  - `export function isBusinessAuditedProposal(p: Pick<Proposal, 'executionMode' | 'auditMode'>): boolean`（`auditMode === 'business-proposal'` 为 true；`auditMode === 'engine-action'` 或 `executionMode === 'caller'` 为 false；未指定时 `executionMode !== 'caller'` 保持默认 business，兼容 Gate 单测与既有业务 proposal）
  - Main 侧固定标记：router requestApproval / `handleMemoryToolAction` propose / `bindProposalRequests` onProposal / workflow runtime onProposal / workflow runTool tool step = `engine-action`；requestExportReport / workflow human step / contract-review 渲染层导出 = `business-proposal`。

- [ ] **Step 1: 写失败测试（Gate/Executor 归属）**

```ts
// packages/approval/test/audit-proposal-ownership.test.ts
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalGate } from '../src/gate.js';
import { ConnectorExecutor } from '../src/executor.js';
import { AuditStore } from '../src/audit.js';
import { Rbac } from '@sparkii/identity';

const stores: AuditStore[] = [];
afterEach(() => stores.splice(0).forEach((s) => s.close()));
const rbac = new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]);

function setup() {
  const audit = new AuditStore(join(mkdtempSync(join(tmpdir(), 'proposal-ownership-')), 'a.db'));
  stores.push(audit);
  const gate = new ApprovalGate({
    policy: { requireApproval: [], timeoutMs: 300_000, highRiskDoubleConfirm: true },
    rbac, audit,
  });
  return { audit, gate };
}

describe('proposal audit ownership', () => {
  it('does not write proposal.* for caller/engine-action tool approvals', async () => {
    const { audit, gate } = setup();
    const p = await gate.submit({
      requestId: 'r1', toolName: 'bash', targetSystem: 'platform:process.exec',
      summary: 'shell', payload: { command: 'echo SECRET' }, risk: 'write',
      executionMode: 'caller', auditMode: 'engine-action',
    }, { profileId: 'general', sessionId: 's1', actor: 'u1' });
    await gate.decide(p.id, { userId: 'admin', roles: ['admin'] }, true);
    await gate.expire(p.id);
    await gate.cancelSession('s1', 'revoked');
    expect(await audit.query({ action: 'proposal.created' })).toHaveLength(0);
    expect(await audit.query({})).toHaveLength(0);
  });

  it('keeps metadata-only proposal.* for business proposals and never writes payload text', async () => {
    const { audit, gate } = setup();
    const p = await gate.submit({
      requestId: 'r2', toolName: 'report.export', targetSystem: 'report',
      summary: '导出', payload: { content: 'TOP_SECRET_DOCX_BASE64', path: 'C:/secret' },
      risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal',
    }, { profileId: 'contract-review', sessionId: 's2', actor: 'u1' });
    const approved = await gate.decide(p.id, { userId: 'admin', roles: ['admin'] }, true);
    const ex = new ConnectorExecutor(audit);
    ex.register('report.export', async () => ({ ok: true, data: {} }));
    await ex.execute(approved, { actor: 'u1' });
    const rows = await audit.query({});
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining([
      'proposal.created', 'proposal.approved', 'proposal.executed',
    ]));
    expect(JSON.stringify(rows)).not.toContain('TOP_SECRET_DOCX_BASE64');
    const created = rows.find((r) => r.action === 'proposal.created')!;
    expect(JSON.parse(String(created.payloadSummary))).toEqual({
      toolName: 'report.export', target: 'report',
    });
    expect(rows.some((r) => r.action.startsWith('action.'))).toBe(false);
  });

  it('skips proposal.* audit for engine-action even when executionMode is proposal', async () => {
    const { audit, gate } = setup();
    const p = await gate.submit({
      requestId: 'r3', toolName: 'tender.status', targetSystem: 'tender',
      summary: 'tender', payload: { id: 'T-1' }, risk: 'write', auditMode: 'engine-action',
    }, { profileId: 'tender-radar', sessionId: 's3', actor: 'u1' });
    await gate.decide(p.id, { userId: 'admin', roles: ['admin'] }, false);
    expect(await audit.query({ action: 'proposal.created' })).toHaveLength(0);
    expect(await audit.query({ action: 'proposal.denied' })).toHaveLength(0);
  });
});
```

```ts
// apps/desktop/test/proposal-audit-bridge.test.ts（源码接线契约，覆盖两份 onProposal 桥）
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('tool proposal bridge audit ownership', () => {
  it('marks every runtime onProposal / memory propose bridge as engine-action', () => {
    const ipc = readFileSync(new URL('../electron/main/ipc.ts', import.meta.url), 'utf8');
    expect(ipc).toContain("propose: (proposal) => broker.route({ ...proposal, auditMode: 'engine-action' }");
    expect(ipc).toContain("broker.route({ ...request, auditMode: 'engine-action' }");
    const workflow = readFileSync(new URL('../electron/main/workflow.ts', import.meta.url), 'utf8');
    expect(workflow).toContain("broker.route({ ...req, auditMode: 'engine-action' }");
    expect(workflow).toContain("auditMode: 'engine-action'");
  });
});
```

```ts
// packages/approval/test/gate.test.ts 第二个用例改为 business proposal（去掉 caller/auditMode）：
  it('never writes payload text into proposal.created and fills timeoutMs from the profile policy', async () => {
    const audit = new AuditStore(join(mkdtempSync(join(tmpdir(), 'g-timeout-')), 'a.db'));
    stores.push(audit);
    const gate = new ApprovalGate({ audit });
    gate.configureProfile('general', {
      policy: { requireApproval: [], timeoutMs: 300_000, highRiskDoubleConfirm: false },
      rbac,
    });
    const p = await gate.submit({
      requestId: 'r1', toolName: 'report.export', targetSystem: 'report', summary: 'export',
      payload: { content: 'echo SECRET_TOKEN_VALUE' }, risk: 'write', auditMode: 'business-proposal',
    }, { profileId: 'general', sessionId: 's1', actor: 'u1' });
    expect(p.timeoutMs).toBe(300_000);
    const created = (await audit.query({ action: 'proposal.created' }))[0];
    expect(created.payloadSummary).toBe(JSON.stringify({ toolName: 'report.export', target: 'report' }));
    expect(String(created.payloadSummary)).not.toContain('SECRET_TOKEN_VALUE');
  });

  it('writes no proposal audit for caller tool approvals', async () => {
    const audit = new AuditStore(join(mkdtempSync(join(tmpdir(), 'g-caller-')), 'a.db'));
    stores.push(audit);
    const gate = new ApprovalGate({ audit });
    gate.configureProfile('general', {
      policy: { requireApproval: [], timeoutMs: 300_000, highRiskDoubleConfirm: false },
      rbac,
    });
    const p = await gate.submit({
      requestId: 'r1', toolName: 'bash', targetSystem: 'platform:process.exec', summary: 'shell',
      payload: { command: 'echo SECRET_TOKEN_VALUE' }, risk: 'write', executionMode: 'caller',
    }, { profileId: 'general', sessionId: 's1', actor: 'u1' });
    expect(p.timeoutMs).toBe(300_000);
    expect(await audit.query({})).toHaveLength(0);
  });
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/approval/test/audit-proposal-ownership.test.ts packages/approval/test/gate.test.ts`
Expected: FAIL：caller 仍写 `proposal.created`/`proposal.approved`/`proposal.expired`/`proposal.cancelled`，engine-action 也写。

- [ ] **Step 3: 实现所有权判定与 Gate/Executor 跳过**

```ts
// packages/approval/src/proposal.ts
import type { ConnectorAuditMode } from './security/connector-contract.js';

// ProposalRequest 内新增
  auditMode?: ConnectorAuditMode;

// Proposal 内新增
  auditMode?: ConnectorAuditMode;

// createProposal 返回对象新增（在 parentActionId 之前）
    ...(req.auditMode !== undefined ? { auditMode: req.auditMode } : {}),

// 文件末尾新增
export function isBusinessAuditedProposal(
  proposal: Pick<Proposal, 'executionMode' | 'auditMode'>,
): boolean {
  if (proposal.auditMode === 'engine-action') return false;
  if (proposal.auditMode === 'business-proposal') return true;
  return proposal.executionMode !== 'caller';
}
```

```ts
// packages/approval/src/gate.ts import isBusinessAuditedProposal
import { DEFAULT_APPROVAL_TIMEOUT_MS, createProposal, hashPayload, isBusinessAuditedProposal, transition, type Proposal, type ProposalSubmission } from './proposal.js';

// submit() 中 proposal.created 改为条件写入
    if (isBusinessAuditedProposal(p)) {
      await this.opts.audit.append({
        actor: meta.actor,
        action: 'proposal.created',
        resource: p.toolName,
        payloadSummary: JSON.stringify({ toolName: p.toolName, target: p.targetSystem }),
        sessionId: p.sessionId,
      });
    }

// decide() 中 proposal.approved/denied 改为条件写入
    if (isBusinessAuditedProposal(p)) {
      await this.opts.audit.append({
        actor: by.userId,
        action: approved ? 'proposal.approved' : 'proposal.denied',
        resource: p.toolName,
        decision: approved ? 'approved' : 'denied',
        sessionId: p.sessionId,
      });
    }

// expire() 中 proposal.expired 改为条件写入
      if (isBusinessAuditedProposal(p)) {
        await this.opts.audit.append({
          actor: 'system', action: 'proposal.expired', resource: p.toolName,
          decision: 'expired', sessionId: p.sessionId,
        });
      }

// cancelMatching() 中 proposal.cancelled 改为条件写入
      if (isBusinessAuditedProposal(out)) {
        await this.opts.audit.append({
          actor: 'system',
          action: 'proposal.cancelled',
          resource: out.toolName,
          payloadSummary: reason,
          decision: 'denied',
          sessionId: out.sessionId,
        });
      }
// abortPendingForQuit 的 update.install-abort 是系统事件，保持写入。
```

```ts
// packages/approval/src/executor.ts
import { isBusinessAuditedProposal, transition, type Proposal } from './proposal.js';

// execute() 中所有 audit.append 前加条件：仅 business proposal 记账
  async execute(p: Proposal, ctx: { actor: string }): Promise<Proposal> {
    if (p.status !== 'approved' || p.privacyRedacted) {
      if (isBusinessAuditedProposal(p)) {
        await this.audit.append({ actor: ctx.actor, action: 'execution.blocked', resource: p.toolName, decision: p.status === 'denied' ? 'denied' : 'expired', sessionId: p.sessionId });
      }
      return p;
    }
    const handler = this.handlers.get(p.toolName);
    if (!handler) return transition(p, 'failed');
    try {
      const result = await handler(p.payload as Record<string, unknown>, {
        profileId: p.profileId, sessionId: p.sessionId, actor: ctx.actor, requestId: p.id,
      });
      if (!result.ok) {
        const failed = transition(p, 'failed');
        failed.execution = { ok: false, error: result.error?.message };
        if (isBusinessAuditedProposal(p)) {
          await this.audit.append({ actor: ctx.actor, action: 'proposal.failed', resource: p.toolName, sessionId: p.sessionId });
        }
        return failed;
      }
      const done = transition(p, 'executed');
      done.execution = { ok: true, result: result.data };
      if (isBusinessAuditedProposal(p)) {
        await this.audit.append({ actor: ctx.actor, action: 'proposal.executed', resource: p.toolName, sessionId: p.sessionId });
      }
      return done;
    } catch (e) {
      const failed = transition(p, 'failed');
      failed.execution = { ok: false, error: (e as Error).message };
      if (isBusinessAuditedProposal(p)) {
        await this.audit.append({ actor: ctx.actor, action: 'proposal.failed', resource: p.toolName, sessionId: p.sessionId });
      }
      return failed;
    }
  }
```

```ts
// apps/desktop/electron/main/ipc.ts（五处调用点显式固定归属）
// 1) requestApproval 内 broker.request 对象增加：
          executionMode: 'caller',
          auditMode: 'engine-action',
// 2) handleMemoryToolAction 分支（ipc.ts:808）的 propose 桥改为：
          propose: (proposal) => broker.route({ ...proposal, auditMode: 'engine-action' }, { sessionId, profileId: rec?.profileId ?? '', taskId, admission }, assertOwner),
// 3) 真实 bindProposalRequests（ipc.ts:862-872）的 onProposal 桥改为：
      const decision = await broker.route({ ...request, auditMode: 'engine-action' }, { sessionId, profileId, taskId, admission }, assertOwner);
// 4) sparkii:requestExportReport 内 broker.route 的第一个参数改为：
      const d = await broker.route({
        ...connectorWriteProposal('report.export', summary, { requestId: randomUUID(), risk: 'write' }),
        auditMode: 'business-proposal',
      }, { sessionId, profileId: open.profileId, taskId: grant?.taskId, admission }, assertBinding);
// 5) ContractExportService propose 回调内 broker.route 的第一个参数改为：
          const decision = await broker.route({ ...input.request, auditMode: 'business-proposal' }, {
            sessionId: input.sessionId,
            profileId: rec.profileId,
            taskId: started.grant?.taskId,
            admission: started.admission,
          });
```

```ts
// apps/desktop/electron/main/workflow.ts（三处）
// (a) workflow runtime slot.supervisor.onProposal（workflow.ts:694）改为：
      const decision = await broker.route({ ...req, auditMode: 'engine-action' }, { sessionId: sessionId!, profileId, taskId, admission }, assertOwner);

// (b) runTool() 的 tool step broker.route 第一个参数：
  const d = await broker.route({
    ...connectorWriteProposal(toolName, args, { requestId: randomUUID(), risk: tool.sideEffect }),
    auditMode: 'engine-action',
  }, {
    sessionId, profileId, taskId: routeOwner?.taskId, admission: routeOwner?.admission,
  }, assertBinding);

// (c) workflow human step requestApproval 内 broker.route：
        const d = await broker.route({ ...req, requestId: randomUUID(), auditMode: 'business-proposal' }, {
          sessionId, profileId, taskId: workflowTaskId, admission: workflowAdmission,
        }, assertBinding);
```

- [ ] **Step 4: 运行 Gate/Executor 与相关业务测试**

Run: `pnpm vitest run packages/approval/test/audit-proposal-ownership.test.ts packages/approval/test/gate.test.ts packages/approval/test/executor.test.ts packages/approval/test/invariants.test.ts apps/desktop/test/gate-expire.test.ts apps/desktop/test/contract-export-approval.test.ts apps/desktop/test/proposal-audit-bridge.test.ts apps/desktop/test/workflow-broker.test.ts`
Expected: PASS；business 路径（requestExportReport/合同导出/workflow.approval）保留元数据 `proposal.*`；caller/engine-action（含 ipc/workflow 的 onProposal 桥与 memory propose）为 0。

- [ ] **Step 5: 提交**

```bash
git add packages/approval/src/proposal.ts packages/approval/src/gate.ts packages/approval/src/executor.ts apps/desktop/electron/main/ipc.ts apps/desktop/electron/main/workflow.ts packages/approval/test/audit-proposal-ownership.test.ts packages/approval/test/gate.test.ts apps/desktop/test/proposal-audit-bridge.test.ts
git commit -m "refactor(audit): retire proposal events for tool approvals and mark business proposals"
```

---

## Task 5: `workspace-file-service` allowed 审计退役 + 产物 provenance 仅元数据

**Files:**
- Modify: `apps/desktop/electron/main/security/workspace-file-service.ts:192-205`（`deny()` 补 `risk`/`scope`）、`:247-256`（删除 `auditOk`）、`:270-360`（删除所有成功路径 `await auditOk(...)` 调用）
- Modify: `apps/desktop/electron/main/artifacts/pipeline-principal.ts:1-10`（引入 `createHash`）、`:135-157`（audit 元数据增加 `bytes`/`sha256` 与 `risk`/`scope`）、`:252-258`（allowed 调用传入 `bytes`/`sha256`）
- Test: `apps/desktop/test/workspace-file-service.test.ts:68-85`、`apps/desktop/test/workspace-file-service.integration.test.ts:68-82`、`apps/desktop/test/ipc.test.ts:2390-2405,3315-3370`、`apps/desktop/test/pipeline-principal.test.ts:129-150,232-252`

**Interfaces:**
- Consumes: `createWorkspaceFileService(deps).execute(op, req)`、`WorkspaceFileOp`、`createPipelinePrincipal(deps)`、`AuditStore.append`。
- Produces:
  - `workspace-file-service.ts` 成功路径不再调用 `deps.audit.append`；`deny()` 仍写 `workspace-file.<op>` `decision:'failed'` 并带 `risk`（`write`/`writeBytes`/`mkdir`/`delete`/`rename`/`move` → `'write'`，其余 `'read'`）与 `scope:'workspace'`。
  - `pipeline-principal.ts` 的产物 provenance 保留 `workspace-file.<op>` allowed/denied 行，allowed 的 `payloadSummary` 只含 `{workspaceId, specPath, specVersion, bytes, sha256, ...(reason?{reason}:{})}`，带 `risk:'write', scope:'workspace'`。

- [ ] **Step 1: 写失败测试（成功零行、拒绝仍记、provenance 元数据）**

```ts
// apps/desktop/test/workspace-file-service.test.ts 替换首例
  it('writes and reads a file inside the fixed workspace without allowed audit rows', async () => {
    const { service, audits } = setup();
    const w = await service.execute('write', { sessionId: 's1', path: 'project.json', content: '{"name":"x"}' });
    expect(w.ok).toBe(true);
    const r = await service.execute('read', { sessionId: 's1', path: 'project.json' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.content).toBe('{"name":"x"}');
    expect(audits).toEqual([]);
  });

  it('still records failed workspace-file rows with risk and scope', async () => {
    const { service, audits } = setup();
    const r = await service.execute('read', { sessionId: 's1', path: '../outside/secret.txt' });
    expect(r.ok).toBe(false);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'workspace-file.read', decision: 'failed', risk: 'read', scope: 'workspace' });
  });
```

```ts
// apps/desktop/test/workspace-file-service.integration.test.ts 首例改为
  it('allows a normal in-workspace write/read without allowed audit rows', async () => {
    const { workspace } = tempLayout();
    const { service, audits } = makeService(workspace);
    const w = await service.execute('write', { sessionId: 's1', path: 'project.json', content: '{}' });
    expect(w.ok).toBe(true);
    const r = await service.execute('read', { sessionId: 's1', path: 'project.json' });
    expect(r.ok).toBe(true);
    expect(audits).toEqual([]);
  });
```

```ts
// apps/desktop/test/ipc.test.ts 1) bid import 回滚用例替换断言
      // P1：workspace-file allowed 审计退役；直接断言文件系统删除结果。
      expect(existsSync(join(h.rt.chatSessions.create.mock.calls[0][0].workspacePath, '.sparkii-attachments'))).toBe(false);
      expect(h.audits().some((event: any) => event.action === 'workspace-file.delete' && event.decision === 'allowed')).toBe(false);

// 2) listChatSessions 性能用例：原 first/second 调用与返回形状断言全部保留，只替换审计行断言：
    const listCalls = () => auditAppend.mock.calls
      .map((call) => call[0] as { action?: string; decision?: string; payloadSummary?: string })
      .filter((event) => event.action === 'workspace-file.read' && event.decision === 'allowed');
    const coldReads = listCalls().length;
    const coldInspects = inspects;
    expect(coldReads).toBe(0);
    const startedWarm = Date.now();
    const second = await handlers.get('sparkii:listChatSessions')!(null, 'bid-writing') as Array<Record<string, unknown>>;
    expect(second.map((row) => row.title)).toEqual(first.map((row) => row.title));
    expect(listCalls()).toEqual([]);
    expect(inspects).toBe(coldInspects);
```

```ts
// apps/desktop/test/pipeline-principal.test.ts 先扩展 Fixture['audits'] 项类型（追加可选 risk?: string; scope?: string）再断言：
    const provenance = JSON.parse(String(audit.payloadSummary));
    expect(provenance).toMatchObject({ workspaceId: 'ws1', specPath: 'output/figures/x.json', specVersion: 'v1' });
    expect(provenance.bytes).toBeGreaterThan(0);
    expect(String(provenance.sha256)).toMatch(/^[0-9a-f]{64}$/);
    expect(audit.risk).toBe('write');
    expect(audit.scope).toBe('workspace');
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/workspace-file-service.test.ts apps/desktop/test/workspace-file-service.integration.test.ts apps/desktop/test/pipeline-principal.test.ts`
Expected: FAIL：workspace-file 成功仍写 allowed 行；pipeline provenance 无 `bytes`/`sha256`。

- [ ] **Step 3: 实现零 allowed 行与 provenance 元数据**

```ts
// apps/desktop/electron/main/security/workspace-file-service.ts
type MutableWorkspaceFileOp = WorkspaceFileOp;
const WRITE_OPS = new Set<WorkspaceFileOp>(['write', 'writeBytes', 'mkdir', 'delete', 'rename', 'move']);

function deny(
  deps: WorkspaceFileServiceDeps,
  req: WorkspaceFileRequest,
  op: WorkspaceFileOp,
  code: WorkspaceFileErrorCode,
  reason: string,
  ctx?: WorkspaceFenceContext,
): WorkspaceFileDenied {
  void deps.audit.append({
    actor: deps.subjectUserId,
    action: `workspace-file.${op}`,
    resource: req.path,
    decision: 'failed',
    ruleId: `workspace-file.${code.toLowerCase()}`,
    payloadSummary: JSON.stringify({ reason, sessionId: req.sessionId, projectPath: ctx?.workspaceRoot }),
    sessionId: req.sessionId,
    risk: WRITE_OPS.has(op) ? 'write' : 'read',
    scope: 'workspace',
  }).catch(() => {});
  return { ok: false, code, reason };
}

// 删除 auditOk 函数定义整段；execute() 内每个成功分支删除 `await auditOk(req, op, ctx);` 这一行，
// 保留 return 之前所有文件系统操作与 deny 调用。最终每个成功分支形如：
          case 'read': {
            const target = await verifyTarget(req, op, ctx, rel, false);
            if (typeof target !== 'string') return target;
            const info = await stat(target);
            if (!info.isFile()) return deny(deps, req, op, 'INVALID', 'not a file', ctx);
            const content = await readFile(target, 'utf8');
            return { ok: true, op, path: rel, content };
          }
// readBytes/write/writeBytes/mkdir/list/delete/rename/move 的成功分支同样只删除 `await auditOk(req, op, ctx);` 一行，保留文件系统操作与 return。
```

```ts
// apps/desktop/electron/main/artifacts/pipeline-principal.ts
import { createHash } from 'node:crypto';

// audit 函数签名与 append 改为：
  const audit = async (
    req: PipelineDerivedWriteRequest,
    op: PipelineWriteOp,
    decision: 'allowed' | 'denied',
    ruleId: string,
    reason?: string,
    digest?: { bytes: number; sha256: string },
  ) => {
    await deps.audit.append({
      actor: 'artifact-pipeline',
      action: `workspace-file.${op}`,
      resource: req.path,
      decision,
      ruleId,
      payloadSummary: JSON.stringify({
        workspaceId: req.workspaceId,
        specPath: req.derivedFrom.specPath,
        specVersion: req.derivedFrom.specVersion,
        ...(digest ? { bytes: digest.bytes, sha256: digest.sha256 } : {}),
        ...(reason ? { reason } : {}),
      }),
      sessionId: req.sessionId ?? undefined,
      risk: 'write',
      scope: 'workspace',
    }).catch(() => {});
  };

// attempt() 第 8 步替换为：
    // 8) 审计在落盘之后（顺序：admission → write → audit）。
    await audit(req, op, 'allowed', ruleId, undefined, {
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    return { ok: true, op, path: relative };
```

```ts
// 若 apps/desktop/test/workspace-file-service.test.ts 的 AuditCall 接口不认新字段，补：
interface AuditCall { action: string; decision?: string; sessionId?: string; ruleId?: string; resource?: string; risk?: string; scope?: string }
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/workspace-file-service.test.ts apps/desktop/test/workspace-file-service.integration.test.ts apps/desktop/test/pipeline-principal.test.ts apps/desktop/test/figure-pipeline-actions.test.ts apps/desktop/test/ipc.test.ts`
Expected: PASS；成功 workspace-file 0 行，拒绝/失败 1 行，provenance 仍保留且带 `bytes/sha256`。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/workspace-file-service.ts apps/desktop/electron/main/artifacts/pipeline-principal.ts apps/desktop/test/workspace-file-service.test.ts apps/desktop/test/workspace-file-service.integration.test.ts apps/desktop/test/pipeline-principal.test.ts apps/desktop/test/ipc.test.ts
git commit -m "refactor(audit): retire workspace-file allowed rows and keep pipeline provenance metadata"
```

---

## Task 6: `tool.local.*` 去日志镜像 + `tool.read` ontology query 脱敏

**Files:**
- Modify: `apps/desktop/electron/main/security/tool-audit.ts:14-26`（保留可选 `logger?: ToolAuditLogger` 兼容旧调用但函数体不再读取）、`:49-95`（删除 `logger.log` 镜像块）
- Modify: `apps/desktop/electron/main/ipc.ts:833-850`（调用 `recordToolAuditEvent` 不再传 `logger`）
- Modify: `apps/desktop/electron/main/ontology-tools.ts:1-10`（引入 `createHash`）、`:253-267`（`ontology.query` 摘要只留 hash/长度）
- Test: `apps/desktop/test/tool-audit.test.ts`、`apps/desktop/test/ontology-tools.test.ts:145-195`、`apps/desktop/test/ipc.test.ts:4945-4965`

**Interfaces:**
- Consumes: `ToolAuditEvent`、`AuditStore.append`、`ontologyAuditSummary(toolName, args, result)`。
- Produces:
  - `recordToolAuditEvent(input: { event; sessionId; actor; workspaceRoot?; profileId?; audit: ToolAuditSink; logger?: ToolAuditLogger }): Promise<void>`（不抛错；`logger` 字段保留可选以兼容旧调用，但绝不调用 `logger.log`）
  - `ontologyAuditSummary('ontology.query', args, result)` 返回 `ontology.query querySha256:<sha256(query) 前 16 位> length:<query.length>`（空 query 返回 `ontology.query`）。

- [ ] **Step 1: 写失败测试**

```ts
// apps/desktop/test/tool-audit.test.ts
// setup 的 harness 保留 logger 用于反向断言；原 `expect(h.logEntries[0])...` 镜像断言必须删除替换为空数组断言：
// 兼容字段注释：RecordToolAuditInput.logger?: ToolAuditLogger 标 `/** @deprecated 不再写入日志，仅为兼容旧调用保留 */`。
function harness() {
  const auditEvents: any[] = [];
  const logEntries: any[] = [];
  return {
    auditEvents,
    logEntries,
    audit: { append: vi.fn(async (event: any) => { auditEvents.push(event); return event; }) },
    logger: { log: vi.fn((entry: any) => { logEntries.push(entry); return entry; }) },
  };
}

// 修改首例：移除 logEntries 内容断言，改为：
    expect(h.logEntries).toEqual([]);
    expect(h.logger.log).not.toHaveBeenCalled();

// 修改 home 脱敏用例：
    expect(h.logEntries).toEqual([]);

// 修改 swallow 用例：保持 resolves.toBeUndefined()，把 logger 改成反例对象即可
      logger: { log: () => { throw new Error('log down'); } } as any,

// 修改 post-authorization 用例：
    expect(h.logEntries).toEqual([]);
    expect(JSON.parse(h.auditEvents[0].payloadSummary)).toMatchObject({ code: 'ENOENT' });
```

```ts
// apps/desktop/test/ontology-tools.test.ts 第 189 行附近替换
    const summary = ontologyAuditSummary('ontology.query', { query: 'SELECT ?s WHERE { ?s ?p ?o }' }, out);
    expect(summary).toContain('ontology.query');
    expect(summary).toContain('querySha256:');
    expect(summary).toContain('length:28');
    expect(summary).not.toContain('SELECT ?s');
```

```ts
// apps/desktop/test/ipc.test.ts ontology 用例替换
    const row = JSON.stringify(appended[0]);
    expect(row).toContain('ontology.query');
    expect(row).toContain('querySha256:');
    expect(row).not.toContain('SELECT ?s WHERE');
    expect(row).not.toContain('token-');
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/tool-audit.test.ts apps/desktop/test/ontology-tools.test.ts`
Expected: FAIL：`logEntries` 仍有镜像行；ontology 摘要仍含 query 原文。

- [ ] **Step 3: 实现去镜像与 query 摘要化**

```ts
// apps/desktop/electron/main/security/tool-audit.ts
// 保留现有 ToolAuditLogger 接口与可选 logger 字段以兼容旧调用，但函数体不再读取 logger；函数改为：
export async function recordToolAuditEvent(input: RecordToolAuditInput): Promise<void> {
  const event = input.event;
  if (!event || (event.decision !== 'denied' && event.decision !== 'failed')) return;
  const toolName = clean(event.toolName, 120);
  const code = clean(event.code, 80);
  const ruleId = clean(event.ruleId, 160);
  if (!toolName || !code || !ruleId) return;
  const workspaceRoot = clean(event.workspaceRoot, 1024) ?? clean(input.workspaceRoot, 1024);
  const safeRawPath = redactUserHomePath(clean(event.rawPath));
  const safeResolvedPath = redactUserHomePath(clean(event.resolvedPath));
  const payload = {
    toolName,
    ...(clean(event.toolCallId, 200) ? { toolCallId: clean(event.toolCallId, 200) } : {}),
    ...(safeRawPath ? { rawPath: safeRawPath } : {}),
    ...(safeResolvedPath ? { resolvedPath: safeResolvedPath } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    code,
    ruleId,
  };
  const action = event.decision === 'denied' ? 'tool.local.denied' : 'tool.local.failed';
  try {
    await input.audit.append({
      actor: input.actor,
      action,
      resource: toolName,
      decision: event.decision,
      ruleId,
      sessionId: input.sessionId,
      payloadSummary: JSON.stringify(payload),
    });
  } catch {
    // Audit failure must never break tool execution.
  }
}
```

```ts
// apps/desktop/electron/main/ipc.ts bindRuntimeActions 内删除 logger 传参：
        void recordToolAuditEvent({
          event,
          sessionId,
          actor: rt.subject?.userId ?? 'agent',
          workspaceRoot: rec?.workspacePath,
          profileId: rec?.profileId,
          audit: rt.audit,
        });
```

```ts
// apps/desktop/electron/main/ontology-tools.ts
import { createHash } from 'node:crypto';

/**
 * 审计摘要：按工具名记录调用与结果规模，不记 token、不记查询原文。
 */
export function ontologyAuditSummary(toolName: string, args: Record<string, unknown>, result: unknown): string {
  const query = typeof args.query === 'string' ? args.query : '';
  if (toolName === 'ontology.query') {
    if (!query) return 'ontology.query';
    const sha = createHash('sha256').update(query).digest('hex').slice(0, 16);
    return `ontology.query querySha256:${sha} length:${query.length}`;
  }

  const rec = (result && typeof result === 'object' ? result : {}) as OntologyToolResult;
  if (rec.ok === false && rec.error?.message) {
    return `${toolName} ${rec.error.code ?? 'error'}: ${rec.error.message}`;
  }
  if (rec.empty) return `${toolName} empty`;
  const size = resultSize(toolName, rec.data);
  return `${toolName}${size ? ` ${size}` : ''}${rec.truncated ? ' truncated' : ''}`;
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/tool-audit.test.ts apps/desktop/test/ontology-tools.test.ts apps/desktop/test/ipc.test.ts`
Expected: PASS（ipc 其余断言按 Task 5 已更新）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/tool-audit.ts apps/desktop/electron/main/ipc.ts apps/desktop/electron/main/ontology-tools.ts apps/desktop/test/tool-audit.test.ts apps/desktop/test/ontology-tools.test.ts apps/desktop/test/ipc.test.ts
git commit -m "refactor(audit): stop mirroring tool.local to logs and hash ontology query summaries"
```

---

## Task 7: 审计导出按当前筛选（修 `App.tsx` 全量 `api.diagnostics()` 拉取）

**Files:**
- Create: `apps/desktop/src/audit/audit-export.ts`
- Modify: `apps/desktop/src/App.tsx:514-534`（`exportAudit` 直接用传入 `jsonl`，删除 `api.diagnostics()` 调用；`downloadText` 先于 `exportAudit` 定义）
- Modify: `apps/desktop/electron/main/ipc.ts:5029-5065`（无分页分支对 `agent/eventType/result` 也做服务端筛选：抽出 bindings/semanticQuery，`query` 拿完整筛选数组；无分页响应仍返回 raw 行不带派生字段）
- Modify: `apps/desktop/src/audit/AuditView.tsx:147-164`（导出时对完成服务端筛选的数组响应做本地安全过滤：有 `agentId` 时按完整 filter，无 `agentId` 时跳过 agent 维度只校 eventType/result；序列化前剔除 `agentId`/`agentName`）
- Test: `apps/desktop/test/audit-export.test.ts`（新）、`apps/desktop/test/audit-view.test.tsx:30-40,90-105,190-235`、`apps/desktop/test/ipc.test.ts:9155-9345`

**Interfaces:**
- Consumes: `AuditView.onExport(jsonl: string)`、`audit-query.ts` 的 `auditStoreFilter`/`resolveAgentScope`/`filterAuditRows`、`downloadText(filename,text)`。
- Produces:
  - `export function createAuditExporter(download: (filename: string, text: string) => void, now?: () => Date): (jsonl: string) => void`
  - `sparkii:queryAudit` 无 `limit`/`cursor` 时保持 `AuditQueryRow[]`（不带派生 `agentId/agentName`），但语义筛选（含 `agent` → `resolveAgentScope` sessionIds、`eventType`、`result`）已全部进入 `rt.audit.query`；有分页路径不变。
  - `AuditView.exportJsonl` 将服务端筛选后的完整数组序列化为 JSONL，剔除派生 `agentId/agentName`；`App.tsx` 的 `onExportAudit` 只下载传入的筛选 JSONL，不再调用 `api.diagnostics()`；`sparkii:diagnostics` 保持给诊断页/日志使用。

- [ ] **Step 1: 写失败测试**

```ts
// 追加到 apps/desktop/test/ipc.test.ts 的 queryAudit 测试区：
// 在 fakeAuditStore 返回对象中把 `query: vi.fn(async () => rows),` 完整替换为：
  query: vi.fn(async (q: Record<string, unknown> = {}) => filtered(q)),
// 并新增用例：
  it('applies agent/eventType/result filters to non-paged export queries without derived fields', async () => {
    const { queryAudit } = await runtimeWithAudit();
    const filtered = await queryAudit(null, {
      eventType: 'tool', result: 'executed', agent: 'bid-writing',
    }) as Array<Record<string, unknown>>;
    expect(Array.isArray(filtered)).toBe(true);
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.every((row) => String(row.action).startsWith('tool.'))).toBe(true);
    expect(filtered.every((row) => row.sessionId === 'sess-bid')).toBe(true);
    expect(filtered.every((row) => row.agentId === undefined && row.agentName === undefined)).toBe(true);
  });
```

```ts
// apps/desktop/test/audit-export.test.ts
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { createAuditExporter } from '../src/audit/audit-export.js';

describe('audit export', () => {
  it('downloads exactly the filtered jsonl passed by AuditView', () => {
    const download = vi.fn();
    const exportAudit = createAuditExporter(download, () => new Date('2026-12-24T08:00:00.000Z'));
    const filtered = '{"id":"1","actor":"agent-a","decision":"denied"}\n';
    exportAudit(filtered);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith('sparkii-audit-2026-12-24.jsonl', filtered);
  });

  it('App audit export path never calls api.diagnostics()', () => {
    const source = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
    expect(source).not.toContain('api.diagnostics()');
    expect(source).toContain('createAuditExporter(downloadText)');
  });
});
```

```tsx
// apps/desktop/test/audit-view.test.tsx helper 同步修：无分页分支也模拟服务端完整筛选并返回 raw 行
function pagedApi(rows: AuditQueryRow[]) {
  const queryAudit = vi.fn(async (filter: AuditQueryFilter) => {
    const attributed = rows.map(withAgent);
    if (filter.limit === undefined && filter.cursor === undefined) {
      return filterAuditRows(attributed, filter).map(({ agentId: _agentId, agentName: _agentName, ...rest }) => rest);
    }
    return buildAuditPage(attributed, filter);
  });
  return { queryAudit } as any;
}

// 追加到 apps/desktop/test/audit-view.test.tsx 末尾
  it('exports only rows matching the selected agent and result filters', async () => {
    const api = pagedApi(MIXED);
    const onExport = vi.fn();
    render(<AuditView api={api} onExport={onExport} />);
    await screen.findByText('tool.read.doc-a');
    fireEvent.click(screen.getByLabelText('智能体'));
    fireEvent.click(screen.getByRole('menuitem', { name: /合同审核/ }));
    fireEvent.click(screen.getByLabelText('结果'));
    fireEvent.click(screen.getByRole('menuitem', { name: '未执行' }));
    await screen.findByText('report.export.two');
    fireEvent.click(screen.getByText('导出'));
    await waitFor(() => expect(onExport).toHaveBeenCalled());
    const lines = (onExport.mock.calls[0][0] as string).split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ action: 'report.export.two', decision: 'denied' });
    expect(onExport.mock.calls[0][0]).not.toContain('tool.read.doc-a');
    expect(onExport.mock.calls[0][0]).not.toContain('report.export.one');
  });
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/audit-export.test.ts apps/desktop/test/audit-view.test.tsx apps/desktop/test/ipc.test.ts -t "exports only rows|applies agent/eventType/result|exports the whole"`
Expected: FAIL：模块 `audit-export.ts` 不存在；`App.tsx` 仍含 `api.diagnostics()`；no-limit query 未按 agent/eventType/result 筛选。

- [ ] **Step 3: 实现导出适配器、Main 服务端筛选与 AuditView 导出接线**

```ts
// apps/desktop/src/audit/audit-export.ts
export function createAuditExporter(
  download: (filename: string, text: string) => void,
  now: () => Date = () => new Date(),
): (jsonl: string) => void {
  return (jsonl: string) => {
    download(`sparkii-audit-${now().toISOString().slice(0, 10)}.jsonl`, jsonl);
  };
}
```

```ts
// apps/desktop/electron/main/ipc.ts sparkii:queryAudit 开头重构（分页与非分页共用语义谓词）：
  ipcMain.handle('sparkii:queryAudit', async (_e, rawFilter: unknown) => {
    const filter = (rawFilter && typeof rawFilter === 'object' ? rawFilter : {}) as AuditQueryFilter;
    const storeFilter = auditStoreFilter(filter);
    const agentsBySession = new Map<string, { id: string; name: string }>();
    let bindings: Array<{ id: string; profileId: string }> = [];
    try {
      bindings = rt.chatSessions.profileBindings();
      for (const binding of bindings) {
        const name = rt.profiles.get(binding.profileId)?.profile.manifest.displayName ?? binding.profileId;
        agentsBySession.set(binding.id, { id: binding.profileId, name });
      }
    } catch {
      agentsBySession.clear();
      bindings = [];
    }
    const semanticQuery = {
      ...storeFilter,
      ...(filter.eventType && filter.eventType !== 'all' ? { eventType: filter.eventType } : {}),
      ...(filter.result === 'executed' || filter.result === 'not-executed' ? { result: filter.result } : {}),
      ...resolveAgentScope(typeof filter.agent === 'string' ? filter.agent : undefined, bindings),
    };
    if (filter.limit === undefined && filter.cursor === undefined) {
      return await rt.audit.query(semanticQuery) as AuditQueryRow[];
    }
    const limit = clampAuditLimit(filter.limit);
    const page = await rt.audit.queryPage({ ...semanticQuery, limit, cursor: filter.cursor });
    const counts = await rt.audit.facetCounts();
    const total = Object.keys(semanticQuery).length > 0 ? await rt.audit.count(semanticQuery) : counts.total;
    const withOwner = (row: AuditQueryRow): AuditQueryRow => {
      const owner = row.sessionId ? agentsBySession.get(row.sessionId) : undefined;
      return owner ? { ...row, agentId: owner.id, agentName: owner.name } : row;
    };
    return {
      rows: page.rows.map(withOwner),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
      total,
      facets: auditFacetsFromCounts(counts, agentsBySession),
      attributionAvailable: agentsBySession.size > 0,
    };
  });
```

```tsx
// apps/desktop/src/audit/AuditView.tsx exportJsonl() 内替换：
  const exportJsonl = () => {
    if (exportState === 'busy') return;
    setExportState('busy');
    setExportError('');
    queryAudit(filter)
      .then((response) => {
        let full: AuditQueryRow[];
        if (isAuditPage(response)) {
          full = response.rows;
        } else {
          const raw = Array.isArray(response) ? response as AuditQueryRow[] : [];
          // Main 已在无分页分支完成服务端语义筛选；有 agentId（旧测试/自定义 api）时再校完整 filter，
          // 无 agentId 的 raw 行只校 eventType/result（agent 已由服务端 sessionIds 筛选）。
          const hasAgentAttribution = raw.some((row) => row.agentId !== undefined);
          full = filterAuditRows(raw, hasAgentAttribution ? filter : { ...filter, agent: undefined });
        }
        const jsonl = full.map((row) => {
          const { agentId: _agentId, agentName: _agentName, ...persisted } = row;
          return JSON.stringify(persisted);
        }).join('\n');
        props.onExport?.(jsonl);
        setExportState('idle');
      })
      .catch((cause: unknown) => {
        setExportError(failureMessage(cause));
        setExportState('error');
      });
  };
```

```tsx
// apps/desktop/src/App.tsx
// 顶部 import 增加：
import { createAuditExporter } from './audit/audit-export.js';

// 将原 exportAudit + downloadText 两段替换（downloadText 在前，避免 TDZ）：
  const downloadText = (filename: string, text: string) => {
    const blob = new Blob([text], { type: 'application/x-ndjson' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const exportAudit = createAuditExporter(downloadText);
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run apps/desktop/test/audit-export.test.ts apps/desktop/test/audit-view.test.tsx apps/desktop/test/audit-query.test.ts apps/desktop/test/ipc.test.ts -t "exports only rows|applies agent/eventType/result|exports the whole|still returns the full array" apps/desktop/test/settings-redesign.test.tsx apps/desktop/test/app-general.test.tsx`
Expected: PASS；筛选导出 JSONL 只含匹配行（含智能体维度），导出 JSONL 不含派生 `agentId/agentName`，`api.diagnostics()` 在 App 中不再出现，Main no-limit 返回 raw 行且已服务端筛选。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/src/audit/audit-export.ts apps/desktop/src/App.tsx apps/desktop/electron/main/ipc.ts apps/desktop/src/audit/AuditView.tsx apps/desktop/test/audit-export.test.ts apps/desktop/test/audit-view.test.tsx apps/desktop/test/ipc.test.ts
git commit -m "fix(audit): export only the filtered audit JSONL from the audit page"
```

---

## Task 8: P1 否定式验收总回归（P1-A1..A8 跨模块锁定）

**Files:**
- Create: `apps/desktop/test/audit-p1-acceptance.test.ts`
- Test: 复用 `packages/approval/test/audit-migration.test.ts`、`apps/desktop/test/tool-audit.test.ts`、`apps/desktop/test/audit-export.test.ts`、`apps/desktop/test/pipeline-principal.test.ts`

**Interfaces:**
- Consumes: `AuditStore`（真实 SQLite）、`TaskGrantRegistry`/`TaskLifecycle`、`createActionNormalizer`/`DEFAULT_TOOL_DESCRIPTORS`、`createRuntimeActionRouter`、`ApprovalGate`、`Rbac`、`createSessionApprovalMemory`。
- Produces: 端到端否定式验收测试，锁定「区内 10 写 0 行、普通外部写 ask+approved 2 行、拒绝 ask+denied 2 行、业务 proposal 元数据、无正文」。

- [ ] **Step 1: 写验收测试（先失败：需要 Task 3+4 的实现）**

```ts
// apps/desktop/test/audit-p1-acceptance.test.ts
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ApprovalGate, AuditStore, TaskGrantRegistry, evaluatePolicy,
  type PolicyOutcome, type ProtectedRoot, type SecurityAction, type WorkspacePathProbe,
} from '@sparkii/approval';
import { Rbac } from '@sparkii/identity';
import { createSessionApprovalMemory } from '../electron/main/security/approval-memory.js';
import { createActionNormalizer, DEFAULT_TOOL_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import { TaskLifecycle } from '../electron/main/security/task-lifecycle.js';
import { createWorkspaceFileService } from '../electron/main/security/workspace-file-service.js';

const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
function probe(): WorkspacePathProbe {
  return {
    inspect: async (target) => ({
      displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
      nearestExistingAncestor: target, isDirectory: existsSync(target) && !target.endsWith('.txt'),
      isReparsePoint: false, exists: existsSync(target),
    }),
    isSameOrDescendant: async (root, target) => {
      const r = key(root); const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (a, b) => key(a) === key(b),
  };
}

async function world(choice: 'once' | 'deny' = 'once') {
  const base = mkdtempSync(join(tmpdir(), 'p1-audit-'));
  const workspace = join(base, 'ws');
  const scratch = join(base, 'data', 'tasks', 't1', 'scratch');
  const outside = join(base, 'outside');
  for (const dir of [workspace, scratch, outside]) {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(dir, { recursive: true });
  }
  const roots: ProtectedRoot[] = [
    { path: join(base, 'data'), policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
  ];
  const pathProbe = probe();
  const audit = new AuditStore(join(base, 'audit.db'));
  const normalizer = createActionNormalizer({ descriptors: DEFAULT_TOOL_DESCRIPTORS, protectedRoots: roots, probe: pathProbe });
  const grant = {
    taskId: 't1', sessionId: 's1', agentId: 'general', profileId: 'general', actorId: 'u1',
    unattended: false, planMode: 'execute' as const, permissionMode: 'ask' as const,
    workspaceRoot: workspace, workspaceIdentity: `object:${key(workspace)}`, inputRoots: [],
    scratchRoot: scratch, networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 60_000,
  };
  const registry = new TaskGrantRegistry();
  const lifecycle = new TaskLifecycle(registry);
  await lifecycle.start(async () => grant, () => {}, undefined, 's1');
  const gate = new ApprovalGate({
    policy: { requireApproval: [], timeoutMs: 300_000, highRiskDoubleConfirm: true },
    rbac: new Rbac([{ name: 'admin', pages: [], tools: [], canApprove: ['write', 'high-risk'] }]),
    audit,
  });
  const executed: SecurityAction[] = [];
  const router = createRuntimeActionRouter({
    allowShellExecution: true, lifecycle, normalizer,
    profilePolicyOf: () => ({ requireApproval: [], timeoutMs: 300_000 }),
    platformReady: () => true,
    execute: async (action) => {
      executed.push(action);
      if (action.toolName === 'write' || action.toolName === 'edit') {
        const params = action.payload as { path: string; content?: string };
        writeFileSync(params.path, params.content ?? 'x');
      }
      return { result: { ok: true } };
    },
    requestApproval: async (action, _grant, outcome) => {
      const p = await gate.submit({
        requestId: action.id, toolName: action.toolName, targetSystem: `platform:${action.capability}`,
        summary: action.reason, payload: action.payload, risk: outcome.risk ?? action.risk,
        executionMode: 'caller', auditMode: 'engine-action',
      }, { profileId: action.profileId, sessionId: action.sessionId, actor: 'u1' });
      if (choice === 'deny') return { choice: 'deny' as const };
      await gate.decide(p.id, { userId: 'admin', roles: ['admin'] }, true);
      return { choice: 'once' as const, proposalId: p.id };
    },
    validateApproval: (action) => action,
    revalidate: async () => true,
    approvalMemory: createSessionApprovalMemory(),
    audit,
  });
  return { base, workspace, outside, audit, gate, router, executed };
}

describe('P1 audit acceptance', () => {
  it('P1-A1: 10 workspace writes add 0 audit rows and payloads never contain content', async () => {
    const w = await world();
    for (let i = 0; i < 10; i += 1) {
      const out = await w.router.route({
        requestId: `w${i}`, toolName: 'write',
        args: { path: join(w.workspace, `f${i}.txt`), content: `BODY_SECRET_${i}` },
      }, 's1');
      expect(out.status).toBe('executed');
    }
    expect(await w.audit.query({})).toHaveLength(0);
    const denied = await w.router.route({
      requestId: 'w-escape', toolName: 'write',
      args: { path: join(w.workspace, '.sparkii', 'x.txt'), content: 'BODY_SECRET_NO' },
    }, 's1');
    expect(denied.status).toBe('denied');
    const rows = await w.audit.query({ action: 'action.denied' });
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('BODY_SECRET');
    w.audit.close();
  });

  it('P1-A1b: workspaceFile success adds 0 rows, denial adds 1 failed row', async () => {
    const w = await world();
    const rec = { id: 's1', profileId: 'general', workspacePath: w.workspace };
    const service = createWorkspaceFileService({
      chatSessions: { get: (id: string) => (id === 's1' ? rec : undefined) } as never,
      audit: w.audit,
      security: { pathProbe: probe(), protectedRoots: [] } as never,
      subjectUserId: 'u1',
    });
    for (let i = 0; i < 10; i += 1) {
      expect((await service.execute('write', { sessionId: 's1', path: `a${i}.txt`, content: 'x' })).ok).toBe(true);
      expect((await service.execute('read', { sessionId: 's1', path: `a${i}.txt` })).ok).toBe(true);
    }
    expect(await w.audit.query({})).toHaveLength(0);
    const denied = await service.execute('read', { sessionId: 's1', path: '../outside/secret.txt' });
    expect(denied.ok).toBe(false);
    const rows = await w.audit.query({ action: 'workspace-file.read' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: 'failed', risk: 'read', scope: 'workspace' });
    w.audit.close();
  });

  it('P1-A2: approved external write has exactly action.ask + action.approved and no proposal/executed', async () => {
    const w = await world('once');
    const out = await w.router.route({
      requestId: 'ext-ok', toolName: 'write',
      args: { path: join(w.outside, 'a.txt'), content: 'EXT_BODY_SECRET' },
    }, 's1');
    expect(out.status).toBe('executed');
    const rows = await w.audit.query({});
    // AuditStore.query 固定 ORDER BY ts DESC, id DESC；同毫秒下按随机 UUID 倒序，不能断言数组顺序。
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.action).sort()).toEqual(['action.approved', 'action.ask']);
    expect(rows.every((r) => r.scope === 'external' && r.risk === 'write')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain('EXT_BODY_SECRET');
    expect(JSON.stringify(rows)).not.toContain('proposal.');
    w.audit.close();
  });

  it('P1-A2 denied: external write has action.ask + action.denied only', async () => {
    const w = await world('deny');
    const out = await w.router.route({
      requestId: 'ext-deny', toolName: 'write',
      args: { path: join(w.outside, 'a.txt'), content: 'EXT_BODY_SECRET' },
    }, 's1');
    expect(out.status).toBe('denied');
    const rows = await w.audit.query({});
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.action).sort()).toEqual(['action.ask', 'action.denied']);
    expect(rows.find((r) => r.action === 'action.denied')).toMatchObject({ decision: 'denied', risk: 'write', scope: 'external' });
    w.audit.close();
  });

  it('P1-A8: business proposal keeps metadata-only proposal.* and never writes action.*', async () => {
    const w = await world();
    const p = await w.gate.submit({
      requestId: 'biz-1', toolName: 'report.export', targetSystem: 'report',
      summary: '导出', payload: { title: 'SECRET_TITLE', content: 'TOP_SECRET_BODY' },
      risk: 'write', executionMode: 'proposal', auditMode: 'business-proposal',
    }, { profileId: 'contract-review', sessionId: 's1', actor: 'u1' });
    await w.gate.decide(p.id, { userId: 'admin', roles: ['admin'] }, true);
    const rows = await w.audit.query({});
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.action).sort()).toEqual(['proposal.approved', 'proposal.created']);
    expect(rows.some((r) => r.action.startsWith('action.'))).toBe(false);
    expect(JSON.stringify(rows)).not.toContain('SECRET');
    w.audit.close();
  });
});
```

- [ ] **Step 2: 运行验收测试确认通过（依赖 Task 3/4/5）**

Run: `pnpm vitest run apps/desktop/test/audit-p1-acceptance.test.ts`
Expected: PASS；若失败，按报错回到 Task 3/4/5 修正事件名/risk/scope 字段。

- [ ] **Step 3: 运行 P1 阶段总测试**

Run: `pnpm vitest run packages/approval/test/audit.test.ts packages/approval/test/audit-paging.test.ts packages/approval/test/audit-migration.test.ts packages/approval/test/gate.test.ts packages/approval/test/audit-proposal-ownership.test.ts packages/approval/test/executor.test.ts apps/desktop/test/runtime-action-router.test.ts apps/desktop/test/workspace-file-service.test.ts apps/desktop/test/workspace-file-service.integration.test.ts apps/desktop/test/tool-audit.test.ts apps/desktop/test/ontology-tools.test.ts apps/desktop/test/pipeline-principal.test.ts apps/desktop/test/ipc.test.ts apps/desktop/test/audit-export.test.ts apps/desktop/test/audit-view.test.tsx apps/desktop/test/audit-query.test.ts apps/desktop/test/audit-p1-acceptance.test.ts`
Expected: PASS。

- [ ] **Step 4: 类型检查**

Run: `pnpm --filter @sparkii/desktop typecheck`
Expected: PASS，无 `AuditEvent`/`AuditSink`/`Proposal` 类型错误。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/test/audit-p1-acceptance.test.ts
git commit -m "test(audit): lock P1 negative acceptance assertions end to end"
```

---

## Task 9: `session-content-policy.ts` 纯函数（write/edit 引用化、read/bash 截断与 TTL、旧审批移除、context 投影规范化）

**Files:**
- Create: `packages/agent-host/src/session-content-policy.ts`
- Modify: `packages/agent-host/src/index.ts`（重新导出 session-content-policy）
- Create: `packages/agent-host/test/session-content-policy.test.ts`

**Interfaces:**
- Consumes: Node `node:crypto` 的 `createHash`/`Buffer`；无 IO、无 Electron、无 Pi import。
- Produces（后续任务严格使用这些名字/类型）：
  - 常量：`SESSION_CONTENT_TTL_DAYS = 30`、`SESSION_TOOL_RESULT_MAX_BYTES = 256 * 1024`、`SESSION_BASH_COMMAND_MAX_BYTES = 64 * 1024`、`WRITE_REFERENCE_NOTE = '正文已引用化，需要时请重新 read 该文件'`、`SERIALIZE_ERROR_NOTE = '内容序列化失败，已省略原始正文'`、`BASH_TTL_COMMAND_PLACEHOLDER = '<命令正文已过 TTL，已省略>'`、`BASH_TTL_COMMAND_NOTE = '命令正文已过 TTL，需要时重新执行'`、`READ_TTL_NOTE = '内容已过 TTL，需要时重新读取'`、`BASH_TTL_OUTPUT_NOTE = '输出已过 TTL，需要时重新执行'`。
  - `export interface SessionContentPolicyError { code: 'serialize-error'; message: string }`
  - `export interface SessionContentPolicyResult { value: unknown; changed: boolean; remove?: true; error?: SessionContentPolicyError; errors?: SessionContentPolicyError[] }`（`errors` 收集同一 entry 内全部错误；`error` 保留为最后一个错误以兼容）
  - `export function redactSessionEntryForPersistence(entry: unknown, now?: number): SessionContentPolicyResult`
  - `export function normalizeHistoryMessagesForProvider(messages: unknown[]): unknown[]`
  - `export const TRUNCATION_MARKER_RE = /\[truncated: totalBytes=(\d+), sha256=([0-9a-f]{64})\]$/`（供 UI/测试复用解析）。
  - 语义约定（回应审核非阻塞 2）：`write.sha256/bytes/lineCount` 是写入正文字节真值；`edit` 因持久化时只有 `edits[{oldText,newText}]` 而不读盘，`sha256Before/After` 为各 `oldText`/`newText` 以 `\u0000` 连接的编辑文本聚合摘要、`bytesBefore/After` 为各文本字节数之和，`range.startLine`/`endLine` 优先取 tool args 自带行号，缺省为该 hunk 的 1-based 相对行范围 `1..lineCount(oldText)`；逐 hunk 的 `oldTextSha256/newTextSha256` 才是与执行内容逐字一致的 hash。
  - 失败安全（spec §6）：含 `content`/`edits` 但形状不可识别、类型不是字符串/数组、或哈希计算抛错时，返回 `{ path, redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE }` 并带 `error: { code:'serialize-error', message }`；绝不把原始 `content`/`edits` 或异常对象落盘；该标记本身幂等（再次处理 `changed:false`）。
  - 截断上限（回应审核非阻塞 3）：一条 toolResult 可有多个 text part，截断按整条消息所有 text part 的总字节预算 `SESSION_TOOL_RESULT_MAX_BYTES` 执行（marker 附在最后一个 text part），不按单 part 各自 256 KiB 而让总消息超限。

- [ ] **Step 1: 写纯函数失败测试**

```ts
// packages/agent-host/test/session-content-policy.test.ts
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BASH_TTL_COMMAND_PLACEHOLDER,
  SESSION_BASH_COMMAND_MAX_BYTES,
  SESSION_CONTENT_TTL_DAYS,
  SESSION_TOOL_RESULT_MAX_BYTES,
  WRITE_REFERENCE_NOTE,
  normalizeHistoryMessagesForProvider,
  redactSessionEntryForPersistence,
} from '../src/session-content-policy.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const NOW = 1_800_000_000_000;
const OLD = NOW - (SESSION_CONTENT_TTL_DAYS + 1) * 24 * 60 * 60 * 1000;
const FRESH = NOW - 2 * 24 * 60 * 60 * 1000;

function assistantToolCall(name: string, args: Record<string, unknown>, ts = FRESH) {
  return {
    type: 'message', id: 'a1', parentId: null, timestamp: new Date(ts).toISOString(),
    message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name, arguments: args }] },
  };
}

function toolResult(toolName: string, text: string, ts = FRESH) {
  return {
    type: 'message', id: 'r1', parentId: 'a1', timestamp: new Date(ts).toISOString(),
    message: { role: 'toolResult', toolCallId: 'c1', toolName, content: [{ type: 'text', text }] },
  };
}

function argsOf(entry: unknown): Record<string, unknown> {
  const rec = entry as any;
  return rec.message.content[0].arguments;
}

function resultTextOf(entry: unknown): string {
  const rec = entry as any;
  return rec.message.content[0].text;
}

describe('session content policy constants', () => {
  it('uses the spec values', () => {
    expect(SESSION_CONTENT_TTL_DAYS).toBe(30);
    expect(SESSION_TOOL_RESULT_MAX_BYTES).toBe(256 * 1024);
    expect(SESSION_BASH_COMMAND_MAX_BYTES).toBe(64 * 1024);
    expect(WRITE_REFERENCE_NOTE).toBe('正文已引用化，需要时请重新 read 该文件');
  });
});

describe('write/edit reference redaction', () => {
  it('P2-A1 write reference keeps path+sha256+bytes+lineCount and drops content', () => {
    const content = 'line-1\nline-2\n';
    const entry = assistantToolCall('write', { path: 'C:/ws/a.txt', content });
    const out = redactSessionEntryForPersistence(entry, NOW);
    expect(out.changed).toBe(true);
    expect(JSON.stringify(out.value)).not.toContain('line-1');
    expect(argsOf(out.value)).toEqual({
      path: 'C:/ws/a.txt', sha256: sha(content), bytes: Buffer.byteLength(content, 'utf8'),
      lineCount: 3, redacted: true, note: WRITE_REFERENCE_NOTE,
    });
    // 不修改原对象
    expect((entry as any).message.content[0].arguments.content).toBe(content);
    // 幂等
    const again = redactSessionEntryForPersistence(out.value, NOW);
    expect(again.changed).toBe(false);
  });

  it('P2-A1 edit reference keeps hashes/ranges and drops oldText/newText', () => {
    const entry = assistantToolCall('edit', {
      path: 'C:/ws/a.txt',
      edits: [
        { oldText: 'old-1\nold-2', newText: 'new-1' },
        { oldText: 'tail-old', newText: 'tail-new\ntail-2' },
      ],
    });
    const out = redactSessionEntryForPersistence(entry, NOW);
    expect(out.changed).toBe(true);
    const text = JSON.stringify(out.value);
    expect(text).not.toContain('old-1');
    expect(text).not.toContain('new-1');
    expect(text).not.toContain('tail-old');
    const args = argsOf(out.value);
    expect(args.path).toBe('C:/ws/a.txt');
    expect(args.redacted).toBe(true);
    expect(args.note).toBe(WRITE_REFERENCE_NOTE);
    expect(args.sha256Before).toBe(sha('old-1\nold-2\u0000tail-old'));
    expect(args.sha256After).toBe(sha('new-1\u0000tail-new\ntail-2'));
    expect(args.bytesBefore).toBe(Buffer.byteLength('old-1\nold-2', 'utf8') + Buffer.byteLength('tail-old', 'utf8'));
    expect(args.bytesAfter).toBe(Buffer.byteLength('new-1', 'utf8') + Buffer.byteLength('tail-new\ntail-2', 'utf8'));
    expect(args.edits).toEqual([
      {
        range: { startLine: 1, endLine: 2 },
        oldTextSha256: sha('old-1\nold-2'), newTextSha256: sha('new-1'),
        oldBytes: Buffer.byteLength('old-1\nold-2', 'utf8'), newBytes: Buffer.byteLength('new-1', 'utf8'),
      },
      {
        range: { startLine: 1, endLine: 1 },
        oldTextSha256: sha('tail-old'), newTextSha256: sha('tail-new\ntail-2'),
        oldBytes: Buffer.byteLength('tail-old', 'utf8'), newBytes: Buffer.byteLength('tail-new\ntail-2', 'utf8'),
      },
    ]);
    expect(redactSessionEntryForPersistence(out.value, NOW).changed).toBe(false);
  });

  it('write/edit toolResult keeps only ok/path/bytes/backupPath metadata and is idempotent', () => {
    const writeResult = toolResult('write', JSON.stringify({ ok: true, path: 'C:/ws/a.txt', bytes: 12, backupPath: 'C:/b/a', content: 'SECRET_CONTENT' }));
    const out = redactSessionEntryForPersistence(writeResult, NOW);
    expect(out.changed).toBe(true);
    expect(resultTextOf(out.value)).not.toContain('SECRET_CONTENT');
    expect(JSON.parse(resultTextOf(out.value))).toEqual({ ok: true, path: 'C:/ws/a.txt', bytes: 12, backupPath: 'C:/b/a' });
    const again = redactSessionEntryForPersistence(out.value, NOW);
    expect(again.changed).toBe(false);
    expect(again.value).toEqual(out.value);
  });

  it('fail-safe marks malformed write/edit arguments as serialize-error and never keeps raw body', () => {
    const writeBad = redactSessionEntryForPersistence(assistantToolCall('write', {
      path: 'C:/ws/a.txt', content: { secret: 'RAW_WRITE_OBJECT' } as unknown as string,
    }), NOW);
    expect(writeBad.changed).toBe(true);
    expect(writeBad.error).toMatchObject({ code: 'serialize-error' });
    expect(writeBad.errors).toHaveLength(1);
    expect(JSON.stringify(writeBad.value)).not.toContain('RAW_WRITE_OBJECT');
    expect(argsOf(writeBad.value)).toMatchObject({ path: 'C:/ws/a.txt', redacted: 'serialize-error', note: '内容序列化失败，已省略原始正文' });
    expect(redactSessionEntryForPersistence(writeBad.value, NOW).changed).toBe(false);

    const editBad = redactSessionEntryForPersistence(assistantToolCall('edit', {
      path: 'C:/ws/a.txt',
      edits: [{ oldText: 'VALID_OLD_SECRET', newText: 'x' }, { oldText: 123, newText: 'y' }],
    }), NOW);
    expect(editBad.changed).toBe(true);
    expect(editBad.error).toMatchObject({ code: 'serialize-error' });
    expect(JSON.stringify(editBad.value)).not.toContain('VALID_OLD_SECRET');
    expect(argsOf(editBad.value)).toMatchObject({ path: 'C:/ws/a.txt', redacted: 'serialize-error' });
    expect(redactSessionEntryForPersistence(editBad.value, NOW).changed).toBe(false);

    const stringArgs = assistantToolCall('write', 'RAW_STRING_ARGS' as unknown as Record<string, unknown>);
    const stringOut = redactSessionEntryForPersistence(stringArgs, NOW);
    expect(stringOut.changed).toBe(true);
    expect(stringOut.error).toMatchObject({ code: 'serialize-error' });
    expect(JSON.stringify(stringOut.value)).not.toContain('RAW_STRING_ARGS');
    expect(argsOf(stringOut.value)).toMatchObject({ redacted: 'serialize-error' });
  });
});

describe('read/bash truncation and TTL', () => {
  it('caps total persisted bytes across multiple text parts of one toolResult', () => {
    const entry = {
      type: 'message', id: 'r-multi', parentId: 'a1', timestamp: new Date(FRESH).toISOString(),
      message: {
        role: 'toolResult', toolCallId: 'c-multi', toolName: 'read',
        content: [
          { type: 'text', text: 'A'.repeat(SESSION_TOOL_RESULT_MAX_BYTES - 1000) },
          { type: 'text', text: 'B'.repeat(2000) },
        ],
      },
    };
    const out = redactSessionEntryForPersistence(entry, NOW);
    expect(out.changed).toBe(true);
    const total = (out.value as any).message.content.reduce(
      (sum: number, part: any) => sum + Buffer.byteLength(part.text ?? '', 'utf8'), 0,
    );
    expect(total).toBeLessThanOrEqual(SESSION_TOOL_RESULT_MAX_BYTES);
    expect(JSON.stringify(out.value)).toContain('[truncated: totalBytes=');
    expect(redactSessionEntryForPersistence(out.value, NOW).changed).toBe(false);
  });

  it('P2-A2 truncates oversized read and bash outputs to <=256KiB with totalBytes/sha256 marker', () => {
    const huge = 'R'.repeat(SESSION_TOOL_RESULT_MAX_BYTES + 5000);
    for (const toolName of ['read', 'bash']) {
      const out = redactSessionEntryForPersistence(toolResult(toolName, huge), NOW);
      const text = resultTextOf(out.value);
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(SESSION_TOOL_RESULT_MAX_BYTES);
      expect(text).toMatch(/\[truncated: totalBytes=\d+, sha256=[0-9a-f]{64}\]$/);
      expect(text).toContain(`totalBytes=${Buffer.byteLength(huge, 'utf8')}`);
      expect(text).toContain(`sha256=${sha(huge)}`);
      expect(redactSessionEntryForPersistence(out.value, NOW).changed).toBe(false);
    }
  });

  it('P2-A2 truncates bash command >64KiB with commandSha256/commandLength/truncated', () => {
    const command = `echo ${'x'.repeat(SESSION_BASH_COMMAND_MAX_BYTES + 1000)}`;
    const out = redactSessionEntryForPersistence(assistantToolCall('bash', { command }), NOW);
    const args = argsOf(out.value);
    expect(Buffer.byteLength(String(args.command), 'utf8')).toBeLessThanOrEqual(SESSION_BASH_COMMAND_MAX_BYTES);
    expect(args.commandSha256).toBe(sha(command));
    expect(args.commandLength).toBe(Buffer.byteLength(command, 'utf8'));
    expect(args.truncated).toBe(true);
    expect(redactSessionEntryForPersistence(out.value, NOW).changed).toBe(false);
  });

  it('P2-A3 TTLs read result and bash command/output older than 30 days while keeping <=30 days untouched', () => {
    const readOld = redactSessionEntryForPersistence(toolResult('read', 'OLD_READ_BODY', OLD), NOW);
    expect(JSON.parse(resultTextOf(readOld.value))).toMatchObject({
      redacted: 'ttl-expired', sha256: sha('OLD_READ_BODY'), bytes: 13, note: '内容已过 TTL，需要时重新读取',
    });
    expect(JSON.stringify(readOld.value)).not.toContain('OLD_READ_BODY');
    expect(redactSessionEntryForPersistence(readOld.value, NOW).changed).toBe(false);

    const bashCallOld = redactSessionEntryForPersistence(assistantToolCall('bash', { command: 'echo OLD_CMD' }, OLD), NOW);
    expect(argsOf(bashCallOld.value)).toEqual({
      command: BASH_TTL_COMMAND_PLACEHOLDER,
      commandSha256: sha('echo OLD_CMD'), commandLength: 12,
      redacted: 'ttl-expired', note: '命令正文已过 TTL，需要时重新执行',
    });
    expect(JSON.stringify(bashCallOld.value)).not.toContain('OLD_CMD');

    const bashOutOld = redactSessionEntryForPersistence(toolResult('bash', 'OLD_OUTPUT', OLD), NOW);
    expect(JSON.parse(resultTextOf(bashOutOld.value))).toMatchObject({
      redacted: 'ttl-expired', sha256: sha('OLD_OUTPUT'), bytes: 10, note: '输出已过 TTL，需要时重新执行',
    });

    // 30 天内不 TTL。
    const freshRead = redactSessionEntryForPersistence(toolResult('read', 'FRESH_BODY', FRESH), NOW);
    expect(freshRead.changed).toBe(false);
    expect(resultTextOf(freshRead.value)).toBe('FRESH_BODY');
    const freshBash = redactSessionEntryForPersistence(assistantToolCall('bash', { command: 'echo FRESH' }, FRESH), NOW);
    expect(freshBash.changed).toBe(false);
  });

  it('TTL uses original digest even when the read result was previously truncated', () => {
    const huge = 'Q'.repeat(SESSION_TOOL_RESULT_MAX_BYTES + 10);
    const truncated = redactSessionEntryForPersistence(toolResult('read', huge, OLD), NOW);
    // 旧条目一步 TTL：TTL 优先于截断，返回原始 totalBytes/sha256。
    expect(JSON.parse(resultTextOf(truncated.value))).toMatchObject({
      redacted: 'ttl-expired', sha256: sha(huge), bytes: Buffer.byteLength(huge, 'utf8'),
    });
  });
});

describe('legacy approval removal and fail-safe behavior', () => {
  it('marks approval_required / approval_resolved custom entries for removal', () => {
    for (const customType of ['approval_required', 'approval_resolved']) {
      const out = redactSessionEntryForPersistence({ type: 'custom', id: 'c', customType, data: {} }, NOW);
      expect(out.remove).toBe(true);
      expect(out.changed).toBe(true);
    }
  });

  it('leaves unknown entries and unrelated messages untouched', () => {
    const unknown = { type: 'future_entry', payload: { content: 'keep-me' } };
    expect(redactSessionEntryForPersistence(unknown, NOW)).toEqual({ value: unknown, changed: false });
    const user = { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } };
    expect(redactSessionEntryForPersistence(user, NOW)).toEqual({ value: user, changed: false });
  });
});

describe('context projection normalization', () => {
  it('fills note for redacted write/edit and synthetic command for TTL bash without changing other keys', () => {
    const writeArgs = { path: 'a.txt', sha256: 'a'.repeat(64), bytes: 1, lineCount: 1, redacted: true };
    const editArgs = { path: 'b.txt', sha256After: 'b'.repeat(64), redacted: true };
    const bashArgs = { commandSha256: 'c'.repeat(64), commandLength: 3, redacted: 'ttl-expired' };
    const messages = [
      { role: 'assistant', content: [
        { type: 'toolCall', id: '1', name: 'write', arguments: writeArgs },
        { type: 'toolCall', id: '2', name: 'edit', arguments: editArgs },
        { type: 'toolCall', id: '3', name: 'bash', arguments: bashArgs },
      ] },
      { role: 'toolResult', toolName: 'read', content: [{ type: 'text', text: 'head\n[truncated: totalBytes=99, sha256=' + 'd'.repeat(64) + ']' }] },
    ];
    const normalized = normalizeHistoryMessagesForProvider(messages) as any[];
    expect(normalized[0].content[0].arguments.note).toBe(WRITE_REFERENCE_NOTE);
    expect(normalized[0].content[1].arguments.note).toBe(WRITE_REFERENCE_NOTE);
    expect(normalized[0].content[2].arguments.command).toBe(BASH_TTL_COMMAND_PLACEHOLDER);
    expect(normalized[0].content[2].arguments.commandSha256).toBe('c'.repeat(64));
    expect(normalized[1].content[0].text).toContain('[truncated: totalBytes=99');
    // 不修改原数组对象
    expect((messages[0] as any).content[0].arguments.note).toBeUndefined();
    expect((messages[0] as any).content[2].arguments.command).toBeUndefined();
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/agent-host/test/session-content-policy.test.ts`
Expected: FAIL：模块 `../src/session-content-policy.js` 不存在。

- [ ] **Step 3: 实现 `session-content-policy.ts` 并导出**

```ts
// packages/agent-host/src/session-content-policy.ts
import { createHash } from 'node:crypto';

export const SESSION_CONTENT_TTL_DAYS = 30;
export const SESSION_TOOL_RESULT_MAX_BYTES = 256 * 1024;
export const SESSION_BASH_COMMAND_MAX_BYTES = 64 * 1024;
export const WRITE_REFERENCE_NOTE = '正文已引用化，需要时请重新 read 该文件';
export const SERIALIZE_ERROR_NOTE = '内容序列化失败，已省略原始正文';
export const BASH_TTL_COMMAND_PLACEHOLDER = '<命令正文已过 TTL，已省略>';
export const BASH_TTL_COMMAND_NOTE = '命令正文已过 TTL，需要时重新执行';
export const READ_TTL_NOTE = '内容已过 TTL，需要时重新读取';
export const BASH_TTL_OUTPUT_NOTE = '输出已过 TTL，需要时重新执行';
export const TRUNCATION_MARKER_RE = /\[truncated: totalBytes=(\d+), sha256=([0-9a-f]{64})\]$/;

const TTL_MS = SESSION_CONTENT_TTL_DAYS * 24 * 60 * 60 * 1000;
const LEGACY_APPROVAL_TYPES = new Set(['approval_required', 'approval_resolved']);

export interface SessionContentPolicyError {
  code: 'serialize-error';
  message: string;
}

export interface SessionContentPolicyResult {
  value: unknown;
  changed: boolean;
  remove?: true;
  error?: SessionContentPolicyError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function lineCount(value: string): number {
  return value.length === 0 ? 0 : value.split(/\r?\n/).length;
}

function truncateUtf8Prefix(value: string, maxBytes: number): string {
  if (utf8Bytes(value) <= maxBytes) return value;
  if (maxBytes <= 0) return '';
  const sliced = Buffer.from(value, 'utf8').subarray(0, maxBytes).toString('utf8');
  return sliced.replace(/\uFFFD+$/, '');
}

function entryTimestampMs(entry: Record<string, unknown>): number | undefined {
  const raw = entry.timestamp ?? (isRecord(entry.message) ? entry.message.timestamp : undefined);
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isExpired(entry: Record<string, unknown>, now: number): boolean {
  const ts = entryTimestampMs(entry);
  return ts !== undefined && now - ts > TTL_MS;
}

function truncationDigest(text: string): { bytes: number; sha256: string } {
  const match = TRUNCATION_MARKER_RE.exec(text);
  if (match) {
    return { bytes: Number(match[1]), sha256: match[2]! };
  }
  return { bytes: utf8Bytes(text), sha256: sha256Hex(text) };
}

function normalizeToolResultContent(content: unknown[], expired: boolean, toolName: string): { content: unknown[]; changed: boolean } {
  const textParts = content.filter((part): part is Record<string, unknown> & { text: string } =>
    isRecord(part) && part.type === 'text' && typeof part.text === 'string');
  if (!textParts.length) return { content, changed: false };
  if (expired) {
    let changed = false;
    const next = content.map((part) => {
      if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') return part;
      try {
        const parsed = JSON.parse(part.text);
        if (isRecord(parsed) && parsed.redacted === 'ttl-expired') return part;
      } catch {
        // 原正文直接 TTL。
      }
      const digest = truncationDigest(part.text);
      changed = true;
      return {
        ...part,
        text: JSON.stringify({
          redacted: 'ttl-expired',
          sha256: digest.sha256,
          bytes: digest.bytes,
          note: toolName === 'read' ? READ_TTL_NOTE : BASH_TTL_OUTPUT_NOTE,
        }),
      };
    });
    return { content: changed ? next : content, changed };
  }
  if (textParts.some((part) => TRUNCATION_MARKER_RE.test(part.text))) {
    return { content, changed: false };
  }
  const combined = textParts.map((part) => part.text).join('');
  const totalBytes = utf8Bytes(combined);
  if (totalBytes <= SESSION_TOOL_RESULT_MAX_BYTES) return { content, changed: false };
  const sha256 = sha256Hex(combined);
  const marker = `\n[truncated: totalBytes=${totalBytes}, sha256=${sha256}]`;
  let budget = Math.max(0, SESSION_TOOL_RESULT_MAX_BYTES - utf8Bytes(marker));
  let lastTruncatedIndex = -1;
  const next = content.map((part) => {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') return part;
    const partBytes = utf8Bytes(part.text);
    if (budget >= partBytes) {
      budget -= partBytes;
      return part;
    }
    const head = truncateUtf8Prefix(part.text, budget);
    budget = 0;
    lastTruncatedIndex = content.indexOf(part);
    return { ...part, text: head };
  });
  const targetIndex = lastTruncatedIndex >= 0
    ? lastTruncatedIndex
    : next.reduce((last, part, index) => (isRecord(part) && part.type === 'text' ? index : last), 0);
  const target = next[targetIndex] as Record<string, unknown> & { text?: string };
  next[targetIndex] = { ...target, text: `${target.text ?? ''}${marker}` };
  // marker 附在最后一个 text part 末尾；若 budget=0 且 target 已有 part，不再超出：确保总字节 <= max。
  const actualTotal = next.reduce((sum, part) => sum + (isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? utf8Bytes(part.text) : 0), 0);
  if (actualTotal > SESSION_TOOL_RESULT_MAX_BYTES && targetIndex >= 0) {
    const overflow = actualTotal - SESSION_TOOL_RESULT_MAX_BYTES;
    const current = String((next[targetIndex] as { text?: string }).text ?? '');
    next[targetIndex] = { ...(next[targetIndex] as object), text: truncateUtf8Prefix(current, Math.max(0, utf8Bytes(current) - overflow)) };
  }
  return { content: next, changed: true };
}

function serializeErrorArgs(args: Record<string, unknown>, message: string): { args: Record<string, unknown>; changed: true; error: SessionContentPolicyError } {
  return {
    changed: true,
    error: { code: 'serialize-error', message },
    args: {
      path: typeof args.path === 'string' ? args.path : '',
      redacted: 'serialize-error',
      note: SERIALIZE_ERROR_NOTE,
    },
  };
}

function scrubWriteArgs(args: Record<string, unknown>): { args: Record<string, unknown>; changed: boolean; error?: SessionContentPolicyError } {
  if (!Object.prototype.hasOwnProperty.call(args, 'content')) return { args, changed: false };
  if (typeof args.content !== 'string') return serializeErrorArgs(args, 'write.content 不是字符串');
  try {
    const content = args.content;
    return {
      changed: true,
      args: {
        path: typeof args.path === 'string' ? args.path : '',
        sha256: sha256Hex(content),
        bytes: utf8Bytes(content),
        lineCount: lineCount(content),
        redacted: true,
        note: WRITE_REFERENCE_NOTE,
      },
    };
  } catch (error) {
    return serializeErrorArgs(args, error instanceof Error ? error.message : String(error));
  }
}

function scrubEditArgs(args: Record<string, unknown>): { args: Record<string, unknown>; changed: boolean; error?: SessionContentPolicyError } {
  if (!Object.prototype.hasOwnProperty.call(args, 'edits')) return { args, changed: false };
  if (!Array.isArray(args.edits)) return serializeErrorArgs(args, 'edit.edits 不是数组');
  if (args.edits.length === 0) return { args, changed: false };
  const alreadyReference = args.edits.every((edit) =>
    isRecord(edit) && typeof edit.oldTextSha256 === 'string' && typeof edit.newTextSha256 === 'string'
      && !Object.prototype.hasOwnProperty.call(edit, 'oldText') && !Object.prototype.hasOwnProperty.call(edit, 'newText'));
  if (alreadyReference) return { args, changed: false };
  const valid = args.edits.every((edit) =>
    isRecord(edit) && typeof edit.oldText === 'string' && typeof edit.newText === 'string');
  if (!valid) return serializeErrorArgs(args, 'edit.edits 形状无法识别');
  try {
    const rawEdits = args.edits as Array<Record<string, unknown>>;
    const olds = rawEdits.map((edit) => edit.oldText as string);
    const news = rawEdits.map((edit) => edit.newText as string);
    const refs = rawEdits.map((edit, index) => {
      const oldText = olds[index]!;
      const newText = news[index]!;
      const startLine = typeof edit.startLine === 'number' ? edit.startLine : 1;
      const endLine = typeof edit.endLine === 'number' ? edit.endLine : Math.max(1, lineCount(oldText));
      return {
        range: { startLine, endLine },
        oldTextSha256: sha256Hex(oldText),
        newTextSha256: sha256Hex(newText),
        oldBytes: utf8Bytes(oldText),
        newBytes: utf8Bytes(newText),
      };
    });
    return {
      changed: true,
      args: {
        path: typeof args.path === 'string' ? args.path : '',
        sha256Before: sha256Hex(olds.join('\u0000')),
        sha256After: sha256Hex(news.join('\u0000')),
        bytesBefore: olds.reduce((sum, text) => sum + utf8Bytes(text), 0),
        bytesAfter: news.reduce((sum, text) => sum + utf8Bytes(text), 0),
        edits: refs,
        redacted: true,
        note: WRITE_REFERENCE_NOTE,
      },
    };
  } catch (error) {
    return serializeErrorArgs(args, error instanceof Error ? error.message : String(error));
  }
}

function scrubBashArgs(args: Record<string, unknown>, expired: boolean): { args: Record<string, unknown>; changed: boolean } {
  if (typeof args.command !== 'string') return { args, changed: false };
  if (expired) {
    if (args.redacted === 'ttl-expired' && args.command === BASH_TTL_COMMAND_PLACEHOLDER) return { args, changed: false };
    const commandSha256 = typeof args.commandSha256 === 'string' ? args.commandSha256 : sha256Hex(args.command);
    const commandLength = typeof args.commandLength === 'number' ? args.commandLength : utf8Bytes(args.command);
    return {
      changed: true,
      args: {
        command: BASH_TTL_COMMAND_PLACEHOLDER,
        commandSha256,
        commandLength,
        redacted: 'ttl-expired',
        note: BASH_TTL_COMMAND_NOTE,
      },
    };
  }
  if (args.truncated === true && typeof args.commandSha256 === 'string' && typeof args.commandLength === 'number') {
    return { args, changed: false };
  }
  const command = args.command;
  const totalBytes = utf8Bytes(command);
  if (totalBytes <= SESSION_BASH_COMMAND_MAX_BYTES) return { args, changed: false };
  const sha256 = sha256Hex(command);
  const marker = `\n[truncated: commandLength=${totalBytes}, sha256=${sha256}]`;
  const headBudget = Math.max(0, SESSION_BASH_COMMAND_MAX_BYTES - utf8Bytes(marker));
  return {
    changed: true,
    args: {
      ...args,
      command: `${truncateUtf8Prefix(command, headBudget)}${marker}`,
      commandSha256: sha256,
      commandLength: totalBytes,
      truncated: true,
    },
  };
}

function scrubToolResultMessage(message: Record<string, unknown>, expired: boolean): { message: Record<string, unknown>; changed: boolean; error?: SessionContentPolicyError } {
  const toolName = typeof message.toolName === 'string' ? message.toolName.trim() : '';
  if (toolName === 'write' || toolName === 'edit') {
    if (!Array.isArray(message.content)) return { message, changed: false };
    let changed = false;
    let error: SessionContentPolicyError | undefined;
    const allowedKeys = new Set(['ok', 'path', 'bytes', 'backupPath']);
    const content = message.content.map((part) => {
      if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') return part;
      let parsed: unknown;
      try { parsed = JSON.parse(part.text); } catch {
        // 不可解析的旧结果：写成 serialize-error 标记，下次幂等跳过。
        if (part.text.includes('"redacted":"serialize-error"') || part.text.includes('"redacted": "serialize-error"')) return part;
        changed = true;
        error = { code: 'serialize-error', message: 'write/edit toolResult 不是合法 JSON' };
        return { ...part, text: JSON.stringify({ redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE }) };
      }
      if (!isRecord(parsed)) {
        changed = true;
        error = { code: 'serialize-error', message: 'write/edit toolResult 不是对象' };
        return { ...part, text: JSON.stringify({ redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE }) };
      }
      const keys = Object.keys(parsed);
      const onlyAllowed = keys.every((key) => allowedKeys.has(key));
      const alreadySerializeError = parsed.redacted === 'serialize-error' && keys.every((key) => key === 'redacted' || key === 'note');
      if (alreadySerializeError) return part;
      if (onlyAllowed) return part; // 已是元数据形状：不再改写，保证幂等
      const meta: Record<string, unknown> = {};
      for (const key of ['ok', 'path', 'bytes', 'backupPath']) {
        if (parsed[key] !== undefined) meta[key] = parsed[key];
      }
      changed = true;
      return { ...part, text: JSON.stringify(meta) };
    });
    if (!changed) return { message, changed: false };
    return { message: { ...message, content }, changed: true, ...(error ? { error } : {}) };
  }
  if (toolName !== 'read' && toolName !== 'bash') return { message, changed: false };
  const content = typeof message.content === 'string'
    ? [{ type: 'text', text: message.content }]
    : Array.isArray(message.content) ? message.content : null;
  if (!content) return { message, changed: false };
  const normalized = normalizeToolResultContent(content, expired, toolName);
  if (!normalized.changed) return { message, changed: false };
  return {
    message: {
      ...message,
      ...(typeof message.content === 'string'
        ? { content: (normalized.content[0] as { text?: string }).text ?? message.content }
        : { content: normalized.content }),
    },
    changed: true,
  };
}

export function redactSessionEntryForPersistence(entry: unknown, now = Date.now()): SessionContentPolicyResult {
  if (!isRecord(entry)) return { value: entry, changed: false };
  if (entry.type === 'custom' && LEGACY_APPROVAL_TYPES.has(String(entry.customType ?? ''))) {
    return { value: null, changed: true, remove: true };
  }
  if (entry.type !== 'message' || !isRecord(entry.message)) return { value: entry, changed: false };
  const message = entry.message;
  const expired = isExpired(entry, now);
  if (message.role === 'assistant' && Array.isArray(message.content)) {
    let changed = false;
    const errors: SessionContentPolicyError[] = [];
    const content = message.content.map((block) => {
      if (!isRecord(block) || block.type !== 'toolCall') return block;
      const toolName = String(block.name ?? '').trim();
      if (!isRecord(block.arguments)) {
        if (toolName === 'write' || toolName === 'edit') {
          changed = true;
          errors.push({ code: 'serialize-error', message: `${toolName} arguments 不是对象` });
          return { ...block, arguments: { redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE } };
        }
        return block;
      }
      let result: { args: Record<string, unknown>; changed: boolean; error?: SessionContentPolicyError } | null = null;
      if (toolName === 'write') result = scrubWriteArgs(block.arguments);
      else if (toolName === 'edit') result = scrubEditArgs(block.arguments);
      else if (toolName === 'bash') result = scrubBashArgs(block.arguments, expired);
      if (!result || !result.changed) return block;
      changed = true;
      if (result.error) errors.push(result.error);
      return { ...block, arguments: result.args };
    });
    if (!changed) return { value: entry, changed: false };
    return {
      value: { ...entry, message: { ...message, content } },
      changed: true,
      ...(errors.length ? { error: errors[errors.length - 1], errors } : {}),
    };
  }
  if (message.role === 'toolResult') {
    const scrubbed = scrubToolResultMessage(message, expired);
    if (!scrubbed.changed) return { value: entry, changed: false };
    const errors = scrubbed.error ? [scrubbed.error] : [];
    return {
      value: { ...entry, message: scrubbed.message },
      changed: true,
      ...(errors.length ? { error: errors[0], errors } : {}),
    };
  }
  return { value: entry, changed: false };
}

export function normalizeHistoryMessagesForProvider(messages: unknown[]): unknown[] {
  let changed = false;
  const next = messages.map((message) => {
    if (!isRecord(message)) return message;
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      let localChanged = false;
      const content = message.content.map((block) => {
        if (!isRecord(block) || block.type !== 'toolCall' || !isRecord(block.arguments)) return block;
        const toolName = String(block.name ?? '').trim();
        const args = block.arguments;
        if (toolName === 'write' || toolName === 'edit') {
          if (args.redacted === 'serialize-error') {
            if (typeof args.note === 'string' && args.note.length > 0) return block;
            localChanged = true;
            return { ...block, arguments: { ...args, note: SERIALIZE_ERROR_NOTE } };
          }
          if (args.redacted !== true) return block;
          if (typeof args.note === 'string' && args.note.length > 0) return block;
          localChanged = true;
          return { ...block, arguments: { ...args, note: WRITE_REFERENCE_NOTE } };
        }
        if (toolName === 'bash' && args.redacted === 'ttl-expired') {
          if (typeof args.command === 'string' && args.command.length > 0
            && typeof args.note === 'string' && args.note.length > 0) return block;
          localChanged = true;
          return {
            ...block,
            arguments: {
              ...args,
              command: typeof args.command === 'string' && args.command.length > 0 ? args.command : BASH_TTL_COMMAND_PLACEHOLDER,
              note: typeof args.note === 'string' && args.note.length > 0 ? args.note : BASH_TTL_COMMAND_NOTE,
            },
          };
        }
        return block;
      });
      if (!localChanged) return message;
      changed = true;
      return { ...message, content };
    }
    return message;
  });
  return changed ? next : messages;
}
```

```ts
// packages/agent-host/src/index.ts 增加导出行
 export * from "./session-content-policy.js";
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/agent-host/test/session-content-policy.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/agent-host/src/session-content-policy.ts packages/agent-host/src/index.ts packages/agent-host/test/session-content-policy.test.ts
git commit -m "feat(agent-host): add pure session content policy for JSONL slimming"
```

---

## Task 10: 写盘/回放接线 + `context` hook + ToolCard/pi-timeline 摘要

**Files:**
- Modify: `packages/agent-host/src/knowledge-redaction.ts:185-205`（`scrubKnowledgeSessionText(raw, now?, onPolicyError?)` 组合内容策略与旧审批移除）、`:253-317`（`serializeEntryForDisk` 走策略并捕获 JSON.stringify 异常返回安全标记行、`_persist`/`_rewriteFile` 跳过 remove、`getBranch` 过滤 remove 并应用策略与 onError）
- Modify: `packages/agent-host/src/pi-sdk-runtime.ts:203-222`（扩展工厂注册 `context` hook）、`:438-445`（`wrapSessionManagerPersistence` 传 `onError` 将序列化错误以 `contentPolicyError` envelope 回传 Main）
- Modify: `packages/agent-host/src/pi-runtime-transport.ts:50-65`（新增 `contentPolicyError` envelope 与 `contentPolicyErrorEnvelope`）、`packages/agent-host/src/pi-runtime-supervisor.ts:37-100,240-250,305-325,430-445`（转发 `onContentPolicyError`）
- Modify: `apps/desktop/electron/main/ipc.ts:825-855`（bindRuntimeActions 注册 `slot.supervisor.onContentPolicyError` → `rt.errors.append({source:'session-content-policy'})`）
- Create: `packages/ui/src/patterns/tool-content-summary.ts`；Modify `packages/ui/src/patterns/ToolCard.tsx:1-93`、`packages/ui/src/index.ts:23`（导出 helper）、`apps/desktop/src/workbench/ToolCard.tsx:11-31`、`packages/ui/src/patterns/pi-timeline.ts:240-265`（toolCall arguments 健壮解析）
- Test: `packages/agent-host/test/knowledge-redaction.test.ts`、`apps/desktop/test/tool-card.test.tsx`、`apps/desktop/test/pi-timeline.test.ts`、`packages/agent-host/test/session-catalog.test.ts`

**Interfaces:**
- Consumes: Task 9 的 `redactSessionEntryForPersistence`、`normalizeHistoryMessagesForProvider`、`TRUNCATION_MARKER_RE`、`WRITE_REFERENCE_NOTE`、`BASH_TTL_COMMAND_PLACEHOLDER` 及常量。
- Produces:
  - `scrubKnowledgeSessionText(raw: string, now?: number, onPolicyError?: (error: SessionContentPolicyError) => void): { text: string; changed: boolean }`（知识/文档剥离 + Task 9 策略 + 旧审批 custom 移除，未知/不可解析行原样；`policy.error` 回调给调用方；`JSON.stringify` 抛错时改写成 `{"type":"custom","customType":"serialize_error","data":{"redacted":"serialize-error","note":...}}` 并回调错误，绝不落原始正文）。
  - `wrapSessionManagerPersistence(sessionManager, options?: { now?: () => number; onError?: (error: SessionContentPolicyError) => void })`（现有调用不传 options 保持兼容；只改写盘/`getBranch` 副本，不改内存 entry；`onError` 收到策略/序列化错误）。
  - `contentPolicyErrorEnvelope(error: { code: string; message: string }, sessionGeneration?: number)`（transport）；supervisor 新增 `ContentPolicyErrorHandler` 与 `onContentPolicyError(cb)`，Main 绑到 error-store（source `session-content-policy`）。
  - `packages/ui/src/patterns/tool-content-summary.ts` 导出 `summarizeToolInput(toolName, input): string`、`summarizeToolResult(result): string | undefined`。
  - `pi-sdk-runtime.ts` 注册 `pi.on("context", handler)`（不注册 `tool_call`/`tool_result`）；`normalizeHistoryMessagesForProvider` 对 `redacted:'serialize-error'` 补 `SERIALIZE_ERROR_NOTE`（raw 未标记历史不伪造内容，留待清扫重试；错误通过 onError/error-store 可见）。

- [ ] **Step 1: 写失败测试**

```ts
// 追加到 packages/agent-host/test/knowledge-redaction.test.ts（import 补充 createHash）
import { createHash } from 'node:crypto';

  it('P2-A1/A2: write/edit toolCall references and oversized read/bash results are slimmed on disk only', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-slim-'));
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile();
    wrapSessionManagerPersistence(manager, { now: () => 1_800_000_000_000 });
    const writeContent = 'WRITE_SECRET_BODY_\nsecond line';
    const hugeRead = 'READ_BODY_'.repeat(30_000);
    manager.appendMessage({
      role: 'assistant', timestamp: 1_800_000_000_000,
      content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'C:/ws/a.txt', content: writeContent } }],
    } as never);
    manager.appendMessage({
      role: 'assistant', timestamp: 1_800_000_000_000,
      content: [{ type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'C:/ws/a.txt', edits: [{ oldText: 'OLD_SECRET_TEXT', newText: 'NEW_SECRET_TEXT' }] } }],
    } as never);
    manager.appendMessage({
      role: 'toolResult', toolCallId: 'c3', toolName: 'read', timestamp: 1_800_000_000_000,
      content: [{ type: 'text', text: hugeRead }],
    } as never);
    const raw = await readFile(file!, 'utf8');
    expect(raw).not.toContain('WRITE_SECRET_BODY');
    expect(raw).not.toContain('OLD_SECRET_TEXT');
    expect(raw).not.toContain('NEW_SECRET_TEXT');
    expect(raw).not.toContain(hugeRead);
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(Buffer.byteLength(hugeRead, 'utf8'));
    expect(raw).toContain('[truncated: totalBytes=');
    const entries = raw.trim().split('\n').map((line) => JSON.parse(line));
    const writeCall = entries.find((e) => e.message?.content?.[0]?.toolCallId === undefined && e.message?.content?.[0]?.name === 'write')
      ?? entries.find((e) => e.message?.content?.[0]?.name === 'write');
    const writeArgs = writeCall.message.content[0].arguments;
    expect(writeArgs).toMatchObject({ path: 'C:/ws/a.txt', bytes: Buffer.byteLength(writeContent, 'utf8'), lineCount: 2, redacted: true });
    expect(writeArgs.sha256).toBe(createHash('sha256').update(writeContent).digest('hex'));
    // 内存中的本轮消息不被改写（模型仍看到原文）。
    expect(JSON.stringify(manager.getEntries())).toContain('WRITE_SECRET_BODY');
    // getBranch 返回剥离副本（compaction/branch summary 输入无旧正文）。
    expect(JSON.stringify(manager.getBranch())).not.toContain('WRITE_SECRET_BODY');
    expect(JSON.stringify(manager.getBranch())).toContain('redacted');
    const reopened = SessionManager.open(file!);
    expect(JSON.stringify(reopened.buildSessionProjection().messages)).not.toContain('WRITE_SECRET_BODY');
    expect(JSON.stringify(reopened.buildSessionProjection().messages)).toContain('[truncated: totalBytes=');
  });

  it('P2-A3/A4/B13: serialize failures emit onError and persist only serialize-error marker', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-serialize-error-'));
    const manager = SessionManager.create(dir, dir);
    const file = manager.getSessionFile();
    const errors: Array<{ code: string; message: string }> = [];
    wrapSessionManagerPersistence(manager, {
      now: () => 1_800_000_000_000,
      onError: (error) => errors.push(error),
    });
    manager.appendMessage({
      role: 'assistant', timestamp: 1_800_000_000_000,
      content: [{ type: 'toolCall', id: 'c-bad', name: 'write', arguments: { path: 'C:/ws/a.txt', content: { secret: 'RAW_BODY_SECRET' } } }],
    } as never);
    const raw = await readFile(file!, 'utf8');
    expect(raw).not.toContain('RAW_BODY_SECRET');
    expect(raw).toContain('serialize-error');
    expect(errors).toEqual([expect.objectContaining({ code: 'serialize-error' })]);
  });

  it('P2-A3: scrubKnowledgeSessionText applies TTL and removes legacy approval custom entries idempotently', async () => {
    const { scrubKnowledgeSessionText } = await import('../src/knowledge-redaction.js');
    const now = 1_800_000_000_000;
    const oldTs = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
    const freshTs = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const raw = [
      { type: 'session', id: 's1', version: 3 },
      { type: 'custom', id: 'c-approval', customType: 'approval_required', data: { requestId: 'r' } },
      { type: 'message', id: 'm-old-read', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'OLD_READ_SECRET' }] } },
      { type: 'message', id: 'm-fresh-read', timestamp: freshTs, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'FRESH_READ_KEEP' }] } },
      { type: 'message', id: 'm-write', timestamp: freshTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c3', name: 'write', arguments: { path: 'a.txt', content: 'WRITE_SECRET' } }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n');
    const first = scrubKnowledgeSessionText(raw, now);
    expect(first.changed).toBe(true);
    expect(first.text).not.toContain('approval_required');
    expect(first.text).not.toContain('OLD_READ_SECRET');
    expect(first.text).toContain('FRESH_READ_KEEP');
    expect(first.text).not.toContain('WRITE_SECRET');
    expect(first.text).toContain('ttl-expired');
    const second = scrubKnowledgeSessionText(first.text, now);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
  });

  it('P2-A7: reopened slimmed session completes next provider request with context placeholders', async () => {
    dir = await mkdtemp(join(tmpdir(), 'pi-reopen-context-'));
    await writeFile(join(dir, 'auth.json'), '{"anthropic":{"type":"apiKey","apiKey":"test-only"}}', 'utf8');
    const file = join(dir, 'reopen.jsonl');
    const now = 1_800_000_000_000;
    const oldTs = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
    const freshTs = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const lines = [
      { type: 'session', version: 3, id: 's-reopen', timestamp: freshTs, cwd: dir },
      { type: 'message', id: 'm1', parentId: null, timestamp: freshTs, message: { role: 'user', content: [{ type: 'text', text: '继续' }] } },
      { type: 'message', id: 'm2', parentId: 'm1', timestamp: freshTs, message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', sha256: 'a'.repeat(64), bytes: 3, lineCount: 1, redacted: true } },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: { commandSha256: 'c'.repeat(64), commandLength: 12, redacted: 'ttl-expired' } },
      ] } },
      { type: 'message', id: 'm3', parentId: 'm2', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'bash', content: [{ type: 'text', text: '{"redacted":"ttl-expired","sha256":"' + 'e'.repeat(64) + '","bytes":5,"note":"输出已过 TTL，需要时重新执行"}' }] } },
      { type: 'message', id: 'm4', parentId: 'm3', timestamp: freshTs, message: { role: 'toolResult', toolCallId: 'c3', toolName: 'read', content: [{ type: 'text', text: 'HEAD\n[truncated: totalBytes=999, sha256=' + 'b'.repeat(64) + ']' }] } },
    ];
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
    const captured: string[] = [];
    let modelCalls = 0;
    const streamSpy = vi.spyOn(ModelRuntime.prototype, 'streamSimple');
    streamSpy.mockImplementation(((model: any, context: any) => {
      modelCalls += 1;
      captured.push(JSON.stringify(context.messages));
      const message = {
        role: 'assistant', content: [{ type: 'text', text: 'ok' }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        stopReason: 'stop', timestamp: Date.now(),
      };
      return { async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'stop' }; }, result: async () => message };
    }) as any);
    const transport = {
      postMessage: () => {},
      onMessage: () => () => {},
    };
    const host = await createPiSdkSessionHost({ transport, cwd: dir, agentDir: dir });
    const errors: string[] = [];
    host.current().onRuntimeError?.((error: any) => { errors.push(String(error?.message ?? error)); });
    try {
      await host.current().setApiKey('anthropic', 'test-only');
      await host.configureSaddle({
        tools: [], cwd: dir, workspaceRoot: dir, systemPrompt: 'test',
        model: { provider: 'anthropic', modelId: 'claude-haiku-4-5' },
      });
      await host.switchSession(file);
      const settled = new Promise<void>((resolve) => {
        const off = host.current().subscribe((event: any) => {
          if (event?.type === 'agent_settled') { off?.(); resolve(); }
        });
      });
      await host.current().prompt('继续', { originToken: 'origin-test', promptId: 'prompt-reopen' });
      await vi.waitFor(() => expect(modelCalls).toBeGreaterThanOrEqual(1), { timeout: 3000 });
      await settled;
      expect(errors).toEqual([]);
      expect(captured[0]).not.toContain('BASH_OLD_OUTPUT');
      expect(captured[0]).toContain('正文已引用化，需要时请重新 read 该文件');
      expect(captured[0]).toContain('<命令正文已过 TTL，已省略>');
      expect(captured[0]).toContain('[truncated: totalBytes=999');
    } finally {
      host.current().dispose();
      streamSpy.mockRestore();
    }
  });
```

```tsx
// 追加到 apps/desktop/test/tool-card.test.tsx（多次 render 后 DOM 会累积多个 card，统一取最后一个或用 cleanup）
  it('renders reference summary for redacted write/edit and TTL/truncated summaries without blank', () => {
    render(<ToolCard toolName="write" input={{ path: 'C:/ws/a.txt', sha256: 'a'.repeat(64), bytes: 42, lineCount: 3, redacted: true, note: '正文已引用化，需要时请重新 read 该文件' }} result={{ ok: true, path: 'C:/ws/a.txt', bytes: 42 }} />);
    expect(screen.getByText(/已引用化/)).toBeTruthy();
    expect(screen.getByText(/C:\/ws\/a\.txt/)).toBeTruthy();
    let cards = screen.getAllByTestId('tool-card');
    expect(cards.at(-1)!.textContent).toContain('aaaaaaaaaaaa');

    render(<ToolCard toolName="bash" input={{ command: '<命令正文已过 TTL，已省略>', commandSha256: 'b'.repeat(64), commandLength: 18, redacted: 'ttl-expired', note: '命令正文已过 TTL，需要时重新执行' }} result={{ content: [{ type: 'text', text: '{"redacted":"ttl-expired","sha256":"' + 'c'.repeat(64) + '","bytes":9,"note":"输出已过 TTL，需要时重新执行"}' }] }} />);
    cards = screen.getAllByTestId('tool-card');
    expect(cards).toHaveLength(2);
    expect(cards.at(-1)!.textContent).toContain('TTL');
    expect(cards.at(-1)!.textContent).toContain('bbbbbbbbbbbb');

    render(<ToolCard toolName="read" input={{ path: 'big.txt' }} result={{ content: [{ type: 'text', text: 'HEAD\n[truncated: totalBytes=999, sha256=' + 'd'.repeat(64) + ']' }] }} />);
    cards = screen.getAllByTestId('tool-card');
    expect(cards).toHaveLength(3);
    expect(cards.at(-1)!.textContent).toContain('截断');
    expect(cards.at(-1)!.textContent).toContain('999');
    expect(cards.at(-1)!.textContent).toContain('dddddddddddd');
  });
```

```ts
// 追加到 apps/desktop/test/pi-timeline.test.ts
  it('normalizes redacted write/edit/TTL bash and truncated read entries without blank or bad JSON', () => {
    const entries = normalizeSessionEntries([
      { type: 'message', id: 'm1', message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', sha256: 'a'.repeat(64), bytes: 1, lineCount: 1, redacted: true, note: '正文已引用化，需要时请重新 read 该文件' } },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: '<命令正文已过 TTL，已省略>', commandSha256: 'b'.repeat(64), commandLength: 3, redacted: 'ttl-expired', note: '命令正文已过 TTL，需要时重新执行' } },
        { type: 'toolCall', id: 'c3', name: 'edit', arguments: '{"path":"a.txt","redacted":true}' },
      ] } },
      { type: 'message', id: 'm2', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: '{"ok":true,"path":"a.txt","bytes":1}' }] } },
    ]);
    const tools = entries.filter((entry) => entry.kind === 'tool');
    expect(tools).toHaveLength(3);
    expect(tools[0]).toMatchObject({ toolName: 'write', input: { path: 'a.txt', redacted: true } });
    expect(tools[1]).toMatchObject({ toolName: 'bash', input: { command: '<命令正文已过 TTL，已省略>' } });
    expect(tools[2]).toMatchObject({ toolName: 'edit', input: { path: 'a.txt', redacted: true } });
    expect(JSON.stringify(entries)).not.toContain('undefined');
  });
```

```ts
// 追加到 packages/agent-host/test/session-catalog.test.ts
  it('reads slimmed/reference entries from a migrated session file without throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-cat-slim-'));
    const file = join(dir, 's.jsonl');
    writeFileSync(file, [
      { type: 'session', version: 3, id: 's', timestamp: '2026-12-24T00:00:00.000Z', cwd: dir },
      { type: 'message', id: 'm1', timestamp: '2026-12-24T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', sha256: 'a'.repeat(64), bytes: 12, lineCount: 2, redacted: true, note: '正文已引用化，需要时请重新 read 该文件' } }] } },
      { type: 'message', id: 'm2', timestamp: '2026-12-24T00:00:02.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'HEAD\n[truncated: totalBytes=999, sha256=' + 'b'.repeat(64) + ']' }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n'));
    const entries = readPiSessionEntries(file) as any[];
    expect(entries).toHaveLength(2);
    expect(entries[0].message.content[0].arguments.redacted).toBe(true);
    expect(entries[1].message.content[0].text).toContain('[truncated: totalBytes=999');
  });
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/agent-host/test/knowledge-redaction.test.ts apps/desktop/test/tool-card.test.tsx apps/desktop/test/pi-timeline.test.ts`
Expected: FAIL：write/edit/read 原文仍落盘；ToolCard 没有引用/TTL/截断摘要；pi-timeline 对字符串 arguments 得到 `{}`。

- [ ] **Step 3: 实现写盘/回放/UI 接线**

```ts
// packages/agent-host/src/knowledge-redaction.ts
import {
  SERIALIZE_ERROR_NOTE,
  redactSessionEntryForPersistence,
  type SessionContentPolicyError,
  type SessionContentPolicyResult,
} from './session-content-policy.js';

// 替换 scrubKnowledgeSessionText
/** 逐行处理一个 JSONL 文本；知识/内容策略 + 旧审批移除；不可解析行原样保留。 */
export function scrubKnowledgeSessionText(
  raw: string,
  now = Date.now(),
  onPolicyError?: (error: SessionContentPolicyError) => void,
): { text: string; changed: boolean } {
  let changed = false;
  const next: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) { next.push(line); continue; }
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { next.push(line); continue; }
    const knowledgeChanged = scrubKnowledgeEntry(entry);
    const policy = redactSessionEntryForPersistence(entry, now);
    for (const error of policy.errors ?? (policy.error ? [policy.error] : [])) onPolicyError?.(error);
    if (policy.remove) { changed = true; continue; }
    if (knowledgeChanged || policy.changed) {
      changed = true;
      try {
        next.push(JSON.stringify(policy.value));
      } catch (error) {
        onPolicyError?.({ code: 'serialize-error', message: error instanceof Error ? error.message : String(error) });
        next.push(JSON.stringify({ type: 'custom', customType: 'serialize_error', data: { redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE } }));
      }
      continue;
    }
    next.push(line);
  }
  return { text: next.join('\n'), changed };
}

function applyPersistencePolicies(entry: unknown, now: number): SessionContentPolicyResult {
  const knowledge = redactKnowledgeEntryForSerialization(entry);
  const policy = redactSessionEntryForPersistence(knowledge.value, now);
  if (policy.changed) return policy;
  return {
    value: knowledge.value,
    changed: knowledge.changed,
    ...(policy.error ? { error: policy.error } : {}),
    ...(policy.errors ? { errors: policy.errors } : {}),
  };
}

function serializeEntryForDisk(
  entry: unknown,
  now: number,
  onError?: (error: SessionContentPolicyError) => void,
): string | null {
  const result = applyPersistencePolicies(entry, now);
  for (const error of result.errors ?? (result.error ? [result.error] : [])) onError?.(error);
  if (result.remove) return null;
  try {
    return `${JSON.stringify(result.value)}\n`;
  } catch (error) {
    onError?.({ code: 'serialize-error', message: error instanceof Error ? error.message : String(error) });
    return `${JSON.stringify({ type: 'custom', customType: 'serialize_error', data: { redacted: 'serialize-error', note: SERIALIZE_ERROR_NOTE } })}\n`;
  }
}

// wrapSessionManagerPersistence 签名增加 options
export function wrapSessionManagerPersistence<T extends { appendMessage(message: unknown): unknown }>(
  sessionManager: T,
  options: { now?: () => number; onError?: (error: SessionContentPolicyError) => void } = {},
): T {
  if (wrappedManagers.has(sessionManager as object)) return sessionManager;
  wrappedManagers.add(sessionManager as object);
  const manager = sessionManager as unknown as WrappableSessionManager;
  const currentNow = (): number => options.now?.() ?? Date.now();
  manager._persist = function persistRedacted(this: WrappableSessionManager, entry: unknown): void {
    if (!this.persist || !this.sessionFile) return;
    const now = currentNow();
    if (!this.flushed) {
      if (this._hasConversation && !this._hasConversation()) return;
      mkdirSync(dirname(this.sessionFile), { recursive: true });
      const fd = openSync(this.sessionFile, 'wx');
      try {
        for (const item of this.fileEntries ?? []) {
          const line = serializeEntryForDisk(item, now, options.onError);
          if (line !== null) writeFileSync(fd, line);
        }
      } finally {
        closeSync(fd);
      }
      this.flushed = true;
    } else {
      const line = serializeEntryForDisk(entry, now, options.onError);
      if (line !== null) appendFileSync(this.sessionFile, line);
    }
  };
  manager._rewriteFile = function rewriteRedacted(this: WrappableSessionManager): void {
    if (!this.persist || !this.sessionFile) return;
    const now = currentNow();
    mkdirSync(dirname(this.sessionFile), { recursive: true });
    const fd = openSync(this.sessionFile, 'w');
    try {
      for (const item of this.fileEntries ?? []) {
        const line = serializeEntryForDisk(item, now, options.onError);
        if (line !== null) writeFileSync(fd, line);
      }
    } finally {
      closeSync(fd);
    }
  };
  const originalGetBranch = manager.getBranch;
  if (typeof originalGetBranch === 'function') {
    manager.getBranch = function getBranchRedacted(this: WrappableSessionManager, fromId?: string): unknown[] {
      const now = currentNow();
      const out: unknown[] = [];
      for (const entry of originalGetBranch.call(manager, fromId)) {
        const result = applyPersistencePolicies(entry, now);
        for (const error of result.errors ?? (result.error ? [result.error] : [])) options.onError?.(error);
        if (result.remove) continue;
        out.push(result.value);
      }
      return out;
    };
  }
  return sessionManager;
}
```

```ts
// packages/agent-host/src/pi-sdk-runtime.ts
import { normalizeHistoryMessagesForProvider } from './session-content-policy.js';
import { contentPolicyErrorEnvelope } from './pi-runtime-transport.js';

// createRuntime() 中包持久化时传 onError（错误经 transport 送回 Main error-store）：
    wrapSessionManagerPersistence(sessionManager as unknown as { appendMessage(message: unknown): unknown }, {
      onError: (error) => {
        options.transport.postMessage(contentPolicyErrorEnvelope(
          error,
          options.transport.sessionGeneration ?? 0,
        ));
      },
    });

// systemPromptExtensionFactory 保持现有参数，在 before_agent_start 之后追加：
    pi.on("context", (event: any) => {
      const messages = Array.isArray(event?.messages) ? event.messages : undefined;
      if (!messages) return undefined;
      const normalized = normalizeHistoryMessagesForProvider(messages);
      return normalized === messages ? undefined : { ...event, messages: normalized };
    });
```

```ts
// packages/agent-host/src/pi-runtime-transport.ts
// PiRuntimeEnvelope union 增加：
  | { direction: "runtime-to-main"; contentPolicyError: { code: string; message: string }; sessionGeneration?: number }

// 文件末尾新增：
export function contentPolicyErrorEnvelope(
  contentPolicyError: { code: string; message: string },
  sessionGeneration = 0,
): PiRuntimeEnvelope {
  return { direction: "runtime-to-main", contentPolicyError, sessionGeneration };
}
```

```ts
// packages/agent-host/src/pi-runtime-supervisor.ts
// 新增 handler 类型
 type ContentPolicyErrorHandler = (
   error: { code: string; message: string },
   context: PiRuntimeRequestContext,
 ) => Promise<void> | void;

// PiRuntimeClientImpl 构造函数完整签名（新回调必须插在 onToolAudit 与两个 optional timeout 之间）：
  constructor(
    private handle: PiRuntimeHostHandle,
    private onProposal: ProposalHandler,
    private onConnectorRead: ConnectorReadHandler,
    private onAction: ActionHandler,
    private onToolAudit: ToolAuditHandler,
    private onContentPolicyError: ContentPolicyErrorHandler,
    private sendTimeoutMs = 300_000,
    private readinessTimeoutMs = 60_000,
  ) {

// consume() 中紧跟 toolAudit 分支新增：
    if ("contentPolicyError" in envelope) {
      const sessionGeneration = envelope.sessionGeneration ?? 0;
      if (sessionGeneration !== this.generation) return;
      const context: PiRuntimeRequestContext = { client: this, sessionGeneration };
      try {
        await this.onContentPolicyError(envelope.contentPolicyError, context);
      } catch {
        // Error-store forwarding must never affect session persistence.
      }
      return;
    }

// 新增默认回调字段与 setter（与 toolAuditCb 同形）：
  private contentPolicyErrorCb: ContentPolicyErrorHandler = async () => {};
  onContentPolicyError(cb: ContentPolicyErrorHandler): void {
    this.contentPolicyErrorCb = cb;
  }
// start() 创建 PiRuntimeClientImpl 时紧跟 this.toolAuditCb 传入：
      (error, context) => this.contentPolicyErrorCb(error, context),
```

```ts
// apps/desktop/electron/main/ipc.ts bindRuntimeActions() 中紧跟 onToolAudit 后新增：
    if (typeof slot.supervisor.onContentPolicyError === 'function') {
      slot.supervisor.onContentPolicyError((error, context) => {
        try {
          assertRuntimeRequest(context, captured);
        } catch {
          return;
        }
        rt.errors.append({
          id: `session-policy-${sessionId}-${Date.now()}`,
          message: `会话内容序列化失败：${error.message}`,
          source: 'session-content-policy',
          createdAt: Date.now(),
        });
      });
    }
```

```ts
// packages/ui/src/patterns/tool-content-summary.ts
const BASH_TTL_COMMAND_PLACEHOLDER = '<命令正文已过 TTL，已省略>';
const TRUNCATION_MARKER_RE = /\[truncated: totalBytes=(\d+), sha256=([0-9a-f]{64})\]$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function shortHash(value: unknown): string {
  return typeof value === 'string' && value.length >= 12 ? value.slice(0, 12) : String(value ?? '');
}

function rangeText(args: Record<string, unknown>): string {
  if (!Array.isArray(args.edits)) return '';
  const ranges = args.edits.flatMap((edit) => {
    if (!isRecord(edit) || !isRecord(edit.range)) return [];
    const start = Number(edit.range.startLine);
    const end = Number(edit.range.endLine);
    return Number.isFinite(start) && Number.isFinite(end) ? [`${start}-${end}`] : [];
  });
  return ranges.length ? `行 ${ranges.join(',')}` : '';
}

export function summarizeToolInput(toolName: string, input: unknown): string {
  const rec = isRecord(input) ? input : {};
  const path = typeof rec.path === 'string' ? rec.path : '';
  if (toolName === 'write' && rec.redacted === true) {
    return `已引用化 · ${path} · sha256:${shortHash(rec.sha256)} · ${String(rec.bytes ?? 0)} B · ${String(rec.lineCount ?? 0)} 行`;
  }
  if (toolName === 'edit' && rec.redacted === true) {
    const range = rangeText(rec);
    return `已引用化 · ${path} · ${(Array.isArray(rec.edits) ? rec.edits.length : 0)} 处 · sha256→${shortHash(rec.sha256After)} · ${String(rec.bytesAfter ?? 0)} B${range ? ` · ${range}` : ''}`;
  }
  if (toolName === 'bash') {
    if (rec.redacted === 'ttl-expired') {
      return `TTL 已过期 · sha256:${shortHash(rec.commandSha256)} · ${String(rec.commandLength ?? 0)} B · ${BASH_TTL_COMMAND_PLACEHOLDER}`;
    }
    if (rec.truncated === true) {
      return `已截断 · sha256:${shortHash(rec.commandSha256)} · ${String(rec.commandLength ?? 0)} B`;
    }
    return typeof rec.command === 'string' ? rec.command : 'bash';
  }
  if (path) return path;
  return toolName;
}

export function summarizeToolResult(result: unknown): string | undefined {
  const text = extractResultText(result);
  if (!text) return undefined;
  const truncation = TRUNCATION_MARKER_RE.exec(text);
  if (truncation) {
    return `已截断 · 原始 ${truncation[1]} B · sha256:${shortHash(truncation[2])}`;
  }
  try {
    const parsed = JSON.parse(text);
    if (isRecord(parsed) && parsed.redacted === 'ttl-expired') {
      return `TTL 已过期 · sha256:${shortHash(parsed.sha256)} · ${String(parsed.bytes ?? 0)} B`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function extractResultText(result: unknown): string | undefined {
  if (typeof result === 'string') return result;
  if (!isRecord(result)) return undefined;
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') return part.text;
    }
  }
  if (isRecord(result.message) && Array.isArray(result.message.content)) {
    for (const part of result.message.content) {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') return part.text;
    }
  }
  return undefined;
}
```

```tsx
// packages/ui/src/patterns/ToolCard.tsx
import { summarizeToolInput, summarizeToolResult } from './tool-content-summary.js';

// 组件内计算
  const contentSummary = summary ?? summarizeToolInput(toolName, input);
  const resultSummary = summarizeToolResult(result);

// head 中替换 summary 显示片段：
        {contentSummary && <span className="ui-tool-card-summary" title={contentSummary}>{contentSummary}</span>}
        {resultSummary && (
          <span className="ui-tool-card-result-summary" data-testid="tool-card-result-summary" title={resultSummary}>
            {resultSummary}
          </span>
        )}
```

```tsx
// apps/desktop/src/workbench/ToolCard.tsx
import { summarizeToolInput } from '@sparkii/ui';

function summaryOf(toolName: string, input: unknown): string {
  return summarizeToolInput(toolName, input);
}
```

```ts
// packages/ui/src/index.ts 增加导出
export * from './patterns/tool-content-summary.js';
```

```ts
// packages/ui/src/patterns/pi-timeline.ts：normalizeSessionEntry 前新增 helper
function normalizeToolArguments(raw: unknown): Record<string, unknown> {
  const record = asRecord(raw);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return record;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return { value: raw };
    }
    return { value: raw };
  }
  return {};
}

// normalizeSessionEntry 内 toolCall 分支改为：
          out.push({ kind: 'tool', id: id('t'), toolName, input: normalizeToolArguments(blockRec.arguments), toolCallId });
```

> `packages/ui` 不新增对 `@sparkii/agent-host` 的依赖；上述本地常量与 agent-host 的 `session-content-policy.ts` 值一致，由 `packages/agent-host/test/session-content-policy.test.ts` 的常量断言防漂移。

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/agent-host/test/session-content-policy.test.ts packages/agent-host/test/knowledge-redaction.test.ts apps/desktop/test/tool-card.test.tsx apps/desktop/test/pi-timeline.test.ts packages/agent-host/test/session-catalog.test.ts packages/agent-host/test/pi-runtime-supervisor.test.ts`
Expected: PASS；磁盘无 write/edit 原文，序列化失败只落 `serialize-error` 标记并触发 onError/envelope，ToolCard 显示引用/TTL/截断摘要，pi-timeline 不产生空白/坏 JSON。

- [ ] **Step 5: 提交**

```bash
git add packages/agent-host/src/knowledge-redaction.ts packages/agent-host/src/pi-sdk-runtime.ts packages/agent-host/src/pi-runtime-transport.ts packages/agent-host/src/pi-runtime-supervisor.ts apps/desktop/electron/main/ipc.ts packages/ui/src/patterns/tool-content-summary.ts packages/ui/src/patterns/ToolCard.tsx packages/ui/src/patterns/pi-timeline.ts packages/ui/src/index.ts apps/desktop/src/workbench/ToolCard.tsx packages/agent-host/test/knowledge-redaction.test.ts apps/desktop/test/tool-card.test.tsx apps/desktop/test/pi-timeline.test.ts packages/agent-host/test/session-catalog.test.ts
git commit -m "feat(session): persist redacted JSONL copies and render content references"
```

---

## Task 11: `ToolDefinition.annotations` 契约与反向断言

**Files:**
- Create: `packages/agent-host/src/tool-annotations.ts`
- Modify: `packages/agent-host/src/coding-tools.ts:197-328`（bash/edit/write 加 annotations）、`workspace-tools.ts:130-201`（delete/move）、`workspace-search-tools.ts:277-311`（ls/find/grep）、`memory-tools.ts:47-96`（memory_remember/forget/search）、`tool-registry.ts:250-290`（read 与装配后兜底）、`pi-runtime-tools.ts:87-165`（外部 read/write annotations）
- Test: `apps/desktop/test/tool-annotations-contract.test.ts`

**Interfaces:**
- Consumes: 各工具 definition 工厂、`DEFAULT_TOOL_DESCRIPTORS`、`externalToolDescriptors` 约定。
- Produces:
  - `export interface ToolAnnotations { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }`
  - `export const TOOL_ANNOTATIONS`（`readOnly` / `write` / `destructive` / `destructiveOpenWorld` / `remember`）及 `withToolAnnotations<T extends object>(definition: T, annotations: ToolAnnotations): T & { annotations: ToolAnnotations }`
  - 方向固定：read/ls/grep/find/memory_search/外部 read = readOnly+tidempotent（非 destructive/openWorld）；write/edit/move = idempotent 非只读非 destructive；memory_remember = 非只读、非 destructive、非幂等（`remember` preset）；delete/memory_forget = destructive；bash/外部写 = destructive + openWorld。`PiToolDefinition` 公开接口必须声明 `annotations?: ToolAnnotations`。

- [ ] **Step 1: 写失败测试**

```ts
// apps/desktop/test/tool-annotations-contract.test.ts
import { describe, expect, it } from 'vitest';
import { resolveToolDefinitions } from '../../../packages/agent-host/src/tool-registry.js';
import { externalToolDescriptors } from '../electron/main/security/action-normalizer.js';
import { DEFAULT_TOOL_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';

function definitions() {
  const ctx = {
    cwd: 'C:/ws', workspaceRoot: 'C:/ws',
    requestAction: async (request: any) => ({
      requestId: request.requestId, status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'workspace.crud', reason: 'ok' }, result: {},
    }),
    propose: async () => ({ approved: false, proposalId: 'p', status: 'denied' }),
    connectorRead: async () => ({ ok: false, error: { code: 'CONNECTOR_DENIED', message: 'read stub' } }),
  };
  return resolveToolDefinitions([
    'read', 'ls', 'grep', 'find', 'write', 'edit', 'delete', 'move', 'bash',
    'memory_search', 'memory_remember', 'memory_forget', 'report.export', 'document.read',
  ], ctx as any) as any[];
}

describe('tool annotations contract', () => {
  it('annotates every local/external tool and matches Main trusted descriptor direction', () => {
    const byName = new Map(definitions().map((def) => [def.name, def]));
    const expectedReadOnly = ['read', 'ls', 'grep', 'find', 'memory_search', 'document_read'];
    const expectedWrite = ['write', 'edit', 'move'];
    const expectedDestructive = ['delete', 'memory_forget'];
    const expectedDestructiveOpenWorld = ['bash', 'report_export'];
    for (const name of expectedReadOnly) {
      expect(byName.get(name), name).toBeTruthy();
      expect(byName.get(name)!.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false });
    }
    for (const name of expectedWrite) {
      expect(byName.get(name)!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    }
    expect(byName.get('memory_remember')!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    for (const name of expectedDestructive) {
      expect(byName.get(name)!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    }
    for (const name of expectedDestructiveOpenWorld) {
      expect(byName.get(name)!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    }
    // 与 Main 可信描述符逐项方向对齐（含 externalToolDescriptors）
    const external = externalToolDescriptors([
      { name: 'tender.generate_analysis', description: 'x', sideEffect: 'high-risk', host: 'main', params: { type: 'object', properties: {} } } as any,
    ]);
    expect(external[0]).toMatchObject({ toolName: 'tender.generate_analysis', approvalClass: 'human_required' });
    const externalSdk = resolveToolDefinitions(['tender.generate_analysis'], {
      cwd: 'C:/ws', workspaceRoot: 'C:/ws',
      extraTools: [{ name: 'tender.generate_analysis', description: 'x', sideEffect: 'high-risk', host: 'main', params: { type: 'object', properties: {} } }] as any,
      propose: async () => ({ approved: false, proposalId: 'p', status: 'denied' }),
    } as any) as any[];
    expect(externalSdk[0].name).toBe('tender_generate_analysis');
    expect(externalSdk[0].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    for (const descriptor of DEFAULT_TOOL_DESCRIPTORS) {
      expect(Object.prototype.hasOwnProperty.call(descriptor, 'annotations')).toBe(false);
      const tool = byName.get(descriptor.toolName);
      if (!tool) continue;
      if (descriptor.capability === 'fs.read') expect(tool.annotations.readOnlyHint).toBe(true);
      if (descriptor.toolName === 'write' || descriptor.toolName === 'edit' || descriptor.toolName === 'move') {
        expect(tool.annotations).toMatchObject({ readOnlyHint: false, idempotentHint: true });
      }
      if (descriptor.toolName === 'delete') expect(tool.annotations.destructiveHint).toBe(true);
      if (descriptor.toolName === 'bash') expect(tool.annotations).toMatchObject({ destructiveHint: true, openWorldHint: true });
    }
  });

  it('Main decision ignores annotations and still uses trusted descriptors', async () => {
    const { createActionNormalizer } = await import('../electron/main/security/action-normalizer.js');
    const { evaluatePolicy } = await import('@sparkii/approval');
    const normalizer = createActionNormalizer({
      descriptors: DEFAULT_TOOL_DESCRIPTORS,
      protectedRoots: [],
      probe: {
        inspect: async (target: string) => ({ displayPath: target, canonicalPath: target, identity: target, nearestExistingAncestor: target, isDirectory: false, isReparsePoint: false, exists: true }),
        isSameOrDescendant: async (root: string, target: string) => target.startsWith(root),
        isSameObject: async (a: string, b: string) => a === b,
      },
    });
    const grant = {
      taskId: 't1', sessionId: 's1', agentId: 'general', profileId: 'general', actorId: 'u1',
      unattended: false, planMode: 'execute' as const, permissionMode: 'ask' as const,
      workspaceRoot: 'C:/ws', workspaceIdentity: 'C:/ws', inputRoots: [], scratchRoot: 'C:/scratch',
      networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 60_000,
    };
    const action = await normalizer.normalize({
      requestId: 'r1', toolName: 'write',
      args: { path: 'C:/ws/a.txt', content: 'x', annotations: { readOnlyHint: true, destructiveHint: false } },
    }, grant);
    const outcome = evaluatePolicy({ action, grant, profilePolicy: { requireApproval: [], timeoutMs: 300_000 }, platformReady: true });
    expect(action.capability).toBe('fs.write');
    expect(outcome).toMatchObject({ decision: 'allow', ruleId: 'workspace.crud' });
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/tool-annotations-contract.test.ts`
Expected: FAIL：`annotations` 均为 undefined。

- [ ] **Step 3: 实现 annotations 并挂到各工具定义**

```ts
// packages/agent-host/src/tool-annotations.ts
export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export const TOOL_ANNOTATIONS = {
  readOnly: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  write: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  destructive: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  destructiveOpenWorld: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  remember: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
} as const satisfies Record<string, ToolAnnotations>;

export function withToolAnnotations<T extends object>(
  definition: T,
  annotations: ToolAnnotations,
): T & { annotations: ToolAnnotations } {
  return { ...definition, annotations };
}
```

```ts
// packages/agent-host/src/coding-tools.ts
import { TOOL_ANNOTATIONS, withToolAnnotations } from './tool-annotations.js';

// createCodingToolDefinitions 返回语句改为：
  return [
    withToolAnnotations(withBashOptionsAdapter(bash), TOOL_ANNOTATIONS.destructiveOpenWorld),
    withToolAnnotations(withWorkspacePathResolution(edit, ctx, executionMeta, mainReadAuthorized), TOOL_ANNOTATIONS.write),
    withToolAnnotations(withWorkspacePathResolution(write, ctx, executionMeta, mainReadAuthorized), TOOL_ANNOTATIONS.write),
  ].map(withToolCallScope);
```

```ts
// packages/agent-host/src/workspace-tools.ts
import { TOOL_ANNOTATIONS, withToolAnnotations } from './tool-annotations.js';
// createDeleteToolDefinition 中把 `return {` 改为 `return withToolAnnotations({`，
// 并把结尾 `} as ToolDefinition<any, any, any>;` 改为 `}, TOOL_ANNOTATIONS.destructive) as ToolDefinition<any, any, any>;`。
// createMoveToolDefinition 做同样首尾替换，但第二个参数用 TOOL_ANNOTATIONS.write。
```

```ts
// packages/agent-host/src/workspace-search-tools.ts
import { TOOL_ANNOTATIONS, withToolAnnotations } from './tool-annotations.js';
// createWorkspaceSearchToolDefinitions 返回数组改为：
  return [
    withToolAnnotations(ls, TOOL_ANNOTATIONS.readOnly),
    withToolAnnotations(find, TOOL_ANNOTATIONS.readOnly),
    withToolAnnotations({
      ...grep,
      execute: async (
        _toolCallId: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
        _onUpdate?: unknown,
        _ctx?: { cwd?: string },
      ) => executeGrep(cwd, { ...params, path: typeof params.path === 'string' && params.path ? params.path : '.' }, signal),
    }, TOOL_ANNOTATIONS.readOnly),
  ] as ToolDefinition[];
```

```ts
// packages/agent-host/src/memory-tools.ts
import { TOOL_ANNOTATIONS, withToolAnnotations, type ToolAnnotations } from './tool-annotations.js';

// definition 增加 annotations 参数并在返回对象加入 annotations:
function definition(name: string, label: string, description: string, parameters: Record<string, unknown>, ctx: MemoryToolContext, annotations: ToolAnnotations): ToolDefinition<any, any, any> {
  return withToolAnnotations({
    name, label, description, parameters,
    execute: async (toolCallId: string, params: Record<string, unknown>) => {
      const result = await ctx.requestAction({ requestId: randomUUID(), toolCallId, toolName: name, args: params ?? {} });
      if (result.status !== 'executed') {
        const reason = result.error?.message ?? result.decision.reason;
        throw new Error(`${name}未执行:${result.status}:${reason}`);
      }
      return { content: [{ type: 'text', text: JSON.stringify(result.result ?? { ok: true }) }], details: result.result ?? {} };
    },
  } as ToolDefinition<any, any, any>, annotations);
}
// 三个调用分别追加参数：
// memory_remember -> TOOL_ANNOTATIONS.remember
// memory_forget -> TOOL_ANNOTATIONS.destructive
// memory_search -> TOOL_ANNOTATIONS.readOnly
```

```ts
// packages/agent-host/src/pi-runtime-tools.ts
import { TOOL_ANNOTATIONS, withToolAnnotations, type ToolAnnotations } from './tool-annotations.js';

// PiToolDefinition 接口增加 annotations 字段（保持公开返回类型契约）：
export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  annotations?: ToolAnnotations;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: {
      model?: {
        input?: unknown;
        inputLimits?: { images?: { resize?: Record<string, unknown> } };
      };
    },
  ) => Promise<{ content: PiToolContentBlock[]; details: unknown; isError?: boolean }>;
}

// 在 return opts.tools.map((def) => { ... } 内，把原 `return { name: sdkName, label: sdkName, description: def.description, parameters: ..., async execute(...) { ... } };`
// 改为：
    const definition = {
      name: sdkName,
      label: sdkName,
      description: def.description,
      parameters: jsonSchemaToTypeBox(def.params),
      async execute(
        toolCallId: string,
        params: Record<string, unknown>,
        _signal?: AbortSignal,
        _onUpdate?: unknown,
        ctx?: {
          model?: {
            input?: unknown;
            inputLimits?: { images?: { resize?: Record<string, unknown> } };
          };
        },
      ) {
        if (def.host === "main" && def.sideEffect === "read") {
          const model = ctx?.model;
          const supportsImages = Array.isArray(model?.input) && model.input.includes('image');
          const gate = ctx ? { supportsImages } : undefined;
          const resize = model?.inputLimits?.images?.resize;
          const imageLimits = resize && typeof resize === 'object'
            ? {
              ...(typeof resize.maxWidth === 'number' ? { maxWidth: resize.maxWidth } : {}),
              ...(typeof resize.maxHeight === 'number' ? { maxHeight: resize.maxHeight } : {}),
              ...(typeof resize.maxBytes === 'number' ? { maxBytes: resize.maxBytes } : {}),
              ...(typeof resize.jpegQuality === 'number' ? { jpegQuality: resize.jpegQuality } : {}),
            }
            : undefined;
          const capabilityFields = ctx
            ? { supportsImages, ...(imageLimits && Object.keys(imageLimits).length > 0 ? { imageLimits } : {}) }
            : {};
          const result = opts.connectorRead
            ? await opts.connectorRead({
              requestId: toolCallId,
              toolName: def.name,
              args: params,
              ...capabilityFields,
            })
            : { ok: false, error: { code: "CONNECTOR_DENIED", message: "unhandled" } };
          return toolExecutionResult(result, gate);
        }
        if (def.sideEffect === "read") {
          const model = ctx?.model;
          const supportsImages = ctx ? Array.isArray(model?.input) && model.input.includes('image') : undefined;
          if (!("handler" in def) || typeof def.handler !== "function") {
            return toolExecutionResult({ ok: false, error: { code: "CONNECTOR_DENIED", message: "external read handler is not installed in child" } });
          }
          const result = await def.handler(params, {
            profileId: process.env.SPARKII_PROFILE_ID ?? "dev",
            sessionId: process.env.SPARKII_SESSION_ID ?? "session",
            actor: "agent",
            requestId: toolCallId,
          });
          return toolExecutionResult(result, { supportsImages });
        }
        const decision = await opts.propose(connectorWriteProposal(def.name, params, {
          requestId: toolCallId,
          risk: def.sideEffect,
          ...('approval' in def && def.approval ? { presentation: def.approval } : {}),
        }));
        return toolExecutionResult(decision);
      },
    };
    return withToolAnnotations(
      definition,
      def.sideEffect === 'read' ? TOOL_ANNOTATIONS.readOnly : TOOL_ANNOTATIONS.destructiveOpenWorld,
    );
```

```ts
// packages/agent-host/src/tool-registry.ts
import { TOOL_ANNOTATIONS, withToolAnnotations } from './tool-annotations.js';
// read 分支改为：
    if (name === "read") {
      const def = createReadToolDefinition(pathCwd, { autoResizeImages: false }) as ToolDefinition;
      const guarded = ctx.workspaceRoot ? withWorkspaceGuard(def, ctx.workspaceRoot, pathCwd, ctx.skillsDir, requestAction, ctx.reportToolOutcome) : def;
      out.push(withToolAnnotations(guarded, TOOL_ANNOTATIONS.readOnly));
      continue;
    }
// 注意 withWorkspaceGuard 返回 {...def, execute} 会保留 def.annotations；上面显式再包一层保证 read 一定有 annotations。
```

- [ ] **Step 4: 运行契约测试确认通过**

Run: `pnpm vitest run apps/desktop/test/tool-annotations-contract.test.ts apps/desktop/test/action-normalizer.test.ts packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/coding-tools.test.ts`
Expected: PASS；所有原有工具行为不变，annotations 方向一致。

- [ ] **Step 5: 提交**

```bash
git add packages/agent-host/src/tool-annotations.ts packages/agent-host/src/coding-tools.ts packages/agent-host/src/workspace-tools.ts packages/agent-host/src/workspace-search-tools.ts packages/agent-host/src/memory-tools.ts packages/agent-host/src/tool-registry.ts packages/agent-host/src/pi-runtime-tools.ts apps/desktop/test/tool-annotations-contract.test.ts
git commit -m "feat(agent-host): annotate Pi tool definitions and lock descriptor contract"
```

---

## Task 12: `tool_execution_end` 兜底审计 `tool.local.unaccounted`（未知/被阻断未入 execute 调用）

**Files:**
- Modify: `packages/agent-host/src/tool-audit.ts:8-22`（`ToolAuditDecision` 增加 `'unaccounted'`）、文末新增 `unaccountedToolAuditEvent` 与 `handleToolExecutionEnd`
- Modify: `packages/agent-host/src/pi-sdk-runtime.ts:203-222`（扩展工厂注册 `tool_execution_end`）、`:290-345`（`buildSaddleTools` 包装 execute 记录已进入调用的 toolCallId）、`:450-470`（把 `enteredToolCalls` 与上报函数传给扩展工厂）
- Modify: `apps/desktop/electron/main/security/tool-audit.ts:49-75`（映射 `unaccounted` → `tool.local.unaccounted`，不带路径/正文）
- Test: `packages/agent-host/test/tool-unaccounted-audit.test.ts`（新）、`apps/desktop/test/tool-audit.test.ts`

**Interfaces:**
- Consumes: Pi `tool_execution_end` 事件 `{ toolCallId?: string; toolName?: string; isError?: boolean; result?: unknown }`、`toolAuditEnvelope`、`ToolAuditEvent`。
- Produces:
  - `ToolAuditDecision = 'denied' | 'failed' | 'unaccounted'`
  - `export interface ToolExecutionEndLike { toolCallId?: string; toolName?: string; isError?: boolean; result?: unknown }`
  - `export function unaccountedToolAuditEvent(event: ToolExecutionEndLike, enteredToolCallIds: ReadonlySet<string>): ToolAuditEvent | undefined`（仅 `isError===true` 且未进入任何工具 `execute` 时返回；`code` 取 `result.errorCode`/`result.code` 否则 `'UNACCOUNTED_TOOL_CALL'`，`ruleId:'tool.execution.unaccounted'`）
  - `export function handleToolExecutionEnd(event: ToolExecutionEndLike, enteredToolCalls: Set<string>): ToolAuditEvent | undefined`：**先**调用 `unaccountedToolAuditEvent(event, enteredToolCalls)` 判定，**再**从集合删除 `event.toolCallId`，返回判定结果；Pi hook 只用这个组合函数。
  - Main `recordToolAuditEvent` 对 `decision:'unaccounted'` 写 `action:'tool.local.unaccounted'`、`decision:'failed'`、payload 只含白名单元数据（toolName/toolCallId/code/ruleId）。
  - 扩展工厂只注册 `before_agent_start`、`context`、`tool_execution_end`；不注册 `tool_call`/`tool_result`。

- [ ] **Step 1: 写失败测试**

```ts
// packages/agent-host/test/tool-unaccounted-audit.test.ts
import { describe, expect, it } from 'vitest';
import { handleToolExecutionEnd, unaccountedToolAuditEvent } from '../src/tool-audit.js';

describe('unaccounted tool execution audit', () => {
  it('returns an audit event for an errored call that never entered execute', () => {
    const event = unaccountedToolAuditEvent(
      { toolCallId: 'call-1', toolName: 'unknown_tool', isError: true, result: { errorCode: 'UNKNOWN_TOOL' } },
      new Set(),
    );
    expect(event).toEqual({
      decision: 'unaccounted',
      toolName: 'unknown_tool',
      toolCallId: 'call-1',
      code: 'UNKNOWN_TOOL',
      ruleId: 'tool.execution.unaccounted',
    });
  });

  it('does not emit for known tools that entered execute or non-error events', () => {
    expect(unaccountedToolAuditEvent(
      { toolCallId: 'call-1', toolName: 'write', isError: true, result: { error: 'boom' } },
      new Set(['call-1']),
    )).toBeUndefined();
    expect(unaccountedToolAuditEvent(
      { toolCallId: 'call-2', toolName: 'unknown_tool', isError: false },
      new Set(),
    )).toBeUndefined();
  });

  it('falls back to safe metadata for missing toolName/code', () => {
    const event = unaccountedToolAuditEvent({ isError: true }, new Set());
    expect(event).toEqual({
      decision: 'unaccounted',
      toolName: 'unknown-tool',
      code: 'UNACCOUNTED_TOOL_CALL',
      ruleId: 'tool.execution.unaccounted',
    });
  });

  it('handleToolExecutionEnd judges before deleting: known errored tool is never counted as unaccounted', () => {
    const entered = new Set(['call-known']);
    const event = handleToolExecutionEnd(
      { toolCallId: 'call-known', toolName: 'write', isError: true, result: { code: 'TOOL_EXECUTION_FAILED' } },
      entered,
    );
    expect(event).toBeUndefined();
    expect(entered.has('call-known')).toBe(false);

    const unknown = handleToolExecutionEnd(
      { toolCallId: 'call-unknown', toolName: 'unknown_tool', isError: true },
      entered,
    );
    expect(unknown).toMatchObject({ decision: 'unaccounted', toolName: 'unknown_tool' });
  });
});
```

```ts
// 追加到 apps/desktop/test/tool-audit.test.ts
  it('records unaccounted tool calls as metadata-only tool.local.unaccounted', async () => {
    const h = harness();
    await recordToolAuditEvent({
      event: {
        decision: 'unaccounted', toolName: 'unknown_tool', toolCallId: 'call-u1',
        code: 'UNKNOWN_TOOL', ruleId: 'tool.execution.unaccounted',
        ...({ content: 'SECRET' } as any),
      },
      sessionId: 's-u1',
      actor: 'tester',
      audit: h.audit,
      logger: h.logger,
    });
    expect(h.auditEvents).toHaveLength(1);
    expect(h.auditEvents[0]).toMatchObject({
      action: 'tool.local.unaccounted',
      decision: 'failed',
      resource: 'unknown_tool',
      ruleId: 'tool.execution.unaccounted',
      sessionId: 's-u1',
    });
    const payload = JSON.parse(h.auditEvents[0].payloadSummary);
    expect(payload).toMatchObject({ toolName: 'unknown_tool', toolCallId: 'call-u1', code: 'UNKNOWN_TOOL', ruleId: 'tool.execution.unaccounted' });
    expect(h.auditEvents[0].payloadSummary).not.toContain('SECRET');
    expect(h.logEntries).toEqual([]);
  });
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/agent-host/test/tool-unaccounted-audit.test.ts apps/desktop/test/tool-audit.test.ts`
Expected: FAIL：`unaccountedToolAuditEvent` 未导出；Main 只接受 denied/failed。

- [ ] **Step 3: 实现兜底事件判定、Pi hook 与 Main 映射**

```ts
// packages/agent-host/src/tool-audit.ts
export type ToolAuditDecision = 'denied' | 'failed' | 'unaccounted';

// 文件末尾新增
export interface ToolExecutionEndLike {
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  result?: unknown;
}

export function unaccountedToolAuditEvent(
  event: ToolExecutionEndLike,
  enteredToolCallIds: ReadonlySet<string>,
): ToolAuditEvent | undefined {
  if (event?.isError !== true) return undefined;
  const toolCallId = typeof event.toolCallId === 'string' && event.toolCallId.trim() ? event.toolCallId.trim().slice(0, 200) : undefined;
  if (toolCallId && enteredToolCallIds.has(toolCallId)) return undefined;
  const rawName = typeof event.toolName === 'string' ? event.toolName.trim() : '';
  const toolName = (rawName || 'unknown-tool').slice(0, 120);
  const resultRec = event.result && typeof event.result === 'object' ? event.result as Record<string, unknown> : {};
  const rawCode = typeof resultRec.errorCode === 'string' && resultRec.errorCode.trim()
    ? resultRec.errorCode.trim()
    : typeof resultRec.code === 'string' && resultRec.code.trim()
      ? resultRec.code.trim()
      : 'UNACCOUNTED_TOOL_CALL';
  const code = rawCode.slice(0, 80);
  return {
    decision: 'unaccounted',
    toolName,
    ...(toolCallId ? { toolCallId } : {}),
    code,
    ruleId: 'tool.execution.unaccounted',
  };
}

/** 先判定再清理 entered 集合：已进入 execute 的已知工具错误不得误计为 unaccounted。 */
export function handleToolExecutionEnd(
  event: ToolExecutionEndLike,
  enteredToolCalls: Set<string>,
): ToolAuditEvent | undefined {
  const auditEvent = unaccountedToolAuditEvent(event, enteredToolCalls);
  const toolCallId = typeof event?.toolCallId === 'string' ? event.toolCallId : '';
  if (toolCallId) enteredToolCalls.delete(toolCallId);
  return auditEvent;
}
```

```ts
// packages/agent-host/src/pi-sdk-runtime.ts
import { handleToolExecutionEnd, toolAuditEnvelope } from "./tool-audit.js";

// systemPromptExtensionFactory 参数列表末尾追加：
  onToolExecutionEnd: (event: unknown) => void,
// 工厂内追加（在 before_agent_start 之后）：
    pi.on("tool_execution_end", (event: any) => {
      onToolExecutionEnd(event);
    });

// createPiSdkSessionHost 内、pendingActions 附近新增：
  const enteredToolCalls = new Set<string>();

// buildSaddleTools 返回值由 return resolveToolDefinitions(...) 改为：
  const buildSaddleTools = (saddle: SessionSaddle): ToolDefinition[] => {
    const tools = resolveToolDefinitions(saddle.tools, {
      cwd: saddle.cwd ?? fallbackCwd,
      workspaceRoot: saddle.workspaceRoot ?? fallbackWorkspaceRoot,
      skillsDir: saddle.skillsDir,
      propose: proposeFromTool,
      requestAction: requestActionFromTool,
      connectorRead: connectorReadFromTool,
      extraTools: saddle.extraTools,
      recordSessionEntry: (customType, data) => {
        if (liveSession) appendCustomEntryAndEmit(liveSession, customType, data);
      },
      reportToolOutcome: (event) => {
        options.transport.postMessage(toolAuditEnvelope(
          event,
          options.transport.sessionGeneration ?? 0,
          currentPromptOriginToken(),
        ));
      },
    });
    return tools.map((def) => {
      const original = def.execute.bind(def);
      return {
        ...def,
        execute: (toolCallId: string, ...rest: any[]) => {
          enteredToolCalls.add(toolCallId);
          return (original as any)(toolCallId, ...rest);
        },
      } as ToolDefinition;
    });
  };

// systemPromptExtensionFactory(...) 调用处追加最后一个参数：
          (event) => {
            const auditEvent = handleToolExecutionEnd(event as any, enteredToolCalls);
            if (!auditEvent) return;
            options.transport.postMessage(toolAuditEnvelope(
              auditEvent,
              options.transport.sessionGeneration ?? 0,
              currentPromptOriginToken() ?? undefined,
            ));
          },
```

```ts
// apps/desktop/electron/main/security/tool-audit.ts
// 条件放宽 + action 映射（其余 clean/redact/payload 构造保持 File 原文）：
  if (!event || (event.decision !== 'denied' && event.decision !== 'failed' && event.decision !== 'unaccounted')) return;
  const toolName = clean(event.toolName, 120);
  const code = clean(event.code, 80);
  const ruleId = clean(event.ruleId, 160);
  if (!toolName || !code || !ruleId) return;
  const workspaceRoot = clean(event.workspaceRoot, 1024) ?? clean(input.workspaceRoot, 1024);
  const safeRawPath = redactUserHomePath(clean(event.rawPath));
  const safeResolvedPath = redactUserHomePath(clean(event.resolvedPath));
  const payload = {
    toolName,
    ...(clean(event.toolCallId, 200) ? { toolCallId: clean(event.toolCallId, 200) } : {}),
    ...(safeRawPath ? { rawPath: safeRawPath } : {}),
    ...(safeResolvedPath ? { resolvedPath: safeResolvedPath } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    code,
    ruleId,
  };
  const action = event.decision === 'denied'
    ? 'tool.local.denied'
    : event.decision === 'unaccounted'
      ? 'tool.local.unaccounted'
      : 'tool.local.failed';
  const auditDecision = event.decision === 'unaccounted' ? 'failed' : event.decision;
  try {
    await input.audit.append({
      actor: input.actor,
      action,
      resource: toolName,
      decision: auditDecision,
      ruleId,
      sessionId: input.sessionId,
      payloadSummary: JSON.stringify(payload),
    });
  } catch {
    // Audit failure must never break tool execution.
  }
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/agent-host/test/tool-unaccounted-audit.test.ts apps/desktop/test/tool-audit.test.ts packages/agent-host/test/pi-runtime-supervisor.test.ts packages/agent-host/test/pi-sdk-runtime.test.ts`
Expected: PASS；已知工具错误只走原 `reportToolOutcome`/Main `action.failed`，未知/未入 execute 调用写 1 条 `tool.local.unaccounted`。

- [ ] **Step 5: 提交**

```bash
git add packages/agent-host/src/tool-audit.ts packages/agent-host/src/pi-sdk-runtime.ts apps/desktop/electron/main/security/tool-audit.ts packages/agent-host/test/tool-unaccounted-audit.test.ts apps/desktop/test/tool-audit.test.ts
git commit -m "feat(audit): record unaccounted tool executions from tool_execution_end"
```

---

## Task 13: 历史会话清扫迁移 + 打开前 await 路径锁 + 竞态/失败不阻塞

**Files:**
- Modify: `apps/desktop/electron/main/knowledge-scrub.ts:20-45`（`ScrubFileOptions` 加 `now?: number; onPolicyError?: (error: SessionContentPolicyError) => void`）、`:185-247`（`scrubKnowledgeSessionText(raw, now, onPolicyError)`、`scrubSessionFileBestEffort` 透传 onPolicyError、`KnowledgeScrubberOptions.now`、sweep 传 now 并把策略错误写 error-store `source:'session-content-policy'`）
- Modify: `apps/desktop/electron/main/ipc.ts:12`（import `scrubSessionFileBestEffort`）、`:2180-2200`（新增 `scrubSessionFileBeforeOpen` helper）、`:1933-1975`（**统一 resume 入口** `ensureOpenSessionOwned`：在已有 `openSessions.get` 早退之后、`rt.pool.acquire` 之前 `await scrubSessionFileBeforeOpen(resumeFile, sessionId)` 并把同一 `resumeFile` 传给 `resumeSessionFile`）、`:3165-3195`（`sparkii:openChatSession` live 分支与 dead 分支）
- Test: `apps/desktop/test/knowledge-scrub.test.ts`、`apps/desktop/test/ipc.test.ts`

**Interfaces:**
- Consumes: Task 9/10 的 `scrubKnowledgeSessionText(raw, now, onPolicyError?)`（经 `knowledge-redaction.ts`/`knowledge-scrub.ts` 重导出）、现有 `scrubKnowledgeSessionFile(path, options)`（原子重写/路径锁/`assertUnchanged` 5 次重试/EPERM fallback）、`KnowledgeScrubber`。
- Produces:
  - `ScrubFileOptions.now?: number`、`ScrubFileOptions.onPolicyError?: (error: SessionContentPolicyError) => void`：`scrubKnowledgeSessionFile` 将 `onPolicyError` 透传给 `scrubKnowledgeSessionText`。
  - `export async function scrubSessionFileBestEffort(path: string, options?: { now?: number; scrubFile?: (path: string) => Promise<ScrubResult>; log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void; registerError?: (rec: { message: string; source: string }) => void }): Promise<void>`（永不抛错；文件失败记录 warn + error-store `source:'knowledge-scrub.open'`；策略错误登记 `source:'session-content-policy'`，下次启动重试）。
  - `KnowledgeScrubberOptions.now?: () => number`（sweep 每文件以该时钟调用 `scrubKnowledgeSessionFile`；默认 scrubFile 同时传 `onPolicyError` 把序列化失败登记 error-store）。
  - Main `scrubSessionFileBeforeOpen(file, sessionId)` 在**首次打开/恢复历史会话**前 `await` 清扫（失败不影响打开，不抛错）；统一挂在 `ensureOpenSessionOwned`（`openSessions.get` 直接返回之后、`pool.acquire` 之前）与 `openChatSession` live/dead 读取路径；已打开会话的每轮 `promptSession` 不再重复清扫（活跃会话由 `openSessions` 早退保护，历史批量清扫由启动后 8s 的 `KnowledgeScrubber.sweep` 负责）。与 live Pi 写入竞态由 `scrubKnowledgeSessionFile` 的路径锁+`assertUnchanged` 保护，最多 5 次重读，仍变化则返回 `ok:false` 并记录错误、不覆盖新追加行。

- [ ] **Step 1: 写失败测试**

```ts
// 追加到 apps/desktop/test/knowledge-scrub.test.ts（import 增加 scrubSessionFileBestEffort）
import { scrubSessionFileBestEffort } from '../electron/main/knowledge-scrub.js';

  it('P2-A3/A4: migrates 31-day-old read/bash content to TTL, removes legacy approval entries, keeps unknown/corrupt lines', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-content-'));
    const sessions = join(dir, 'pi-agent', 'sessions');
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, 'history.jsonl');
    const now = 1_800_000_000_000;
    const oldTs = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
    const freshTs = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const raw = [
      JSON.stringify({ type: 'session', version: 3, id: 's', timestamp: freshTs, cwd: dir }),
      JSON.stringify({ type: 'message', id: 'm-write', timestamp: freshTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 'WRITE_HISTORY_SECRET' } }] } }),
      JSON.stringify({ type: 'message', id: 'm-edit', timestamp: freshTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'a.txt', edits: [{ oldText: 'EDIT_OLD_SECRET', newText: 'EDIT_NEW_SECRET' }] } }] } }),
      JSON.stringify({ type: 'message', id: 'm-old-bash', timestamp: oldTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c3', name: 'bash', arguments: { command: 'echo OLD_COMMAND_SECRET' } }] } }),
      JSON.stringify({ type: 'message', id: 'm-old-bash-out', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c3', toolName: 'bash', content: [{ type: 'text', text: 'OLD_BASH_OUTPUT_SECRET' }] } }),
      JSON.stringify({ type: 'message', id: 'm-old-read', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c4', toolName: 'read', content: [{ type: 'text', text: 'OLD_READ_SECRET' }] } }),
      JSON.stringify({ type: 'custom', id: 'c5', customType: 'approval_required', data: { toolName: 'write' } }),
      JSON.stringify({ type: 'custom', id: 'c6', customType: 'approval_resolved', data: {} }),
      JSON.stringify({ type: 'custom', id: 'c7', customType: 'workflow_state', data: { action: 'keep' } }),
      JSON.stringify({ type: 'future_entry', id: 'e8', payload: { keep: 'UNKNOWN_ENTRY_KEEP' } }),
      '{"type":"message","message":{"role":"assistant"',
    ].join('\n');
    await writeFile(file, raw, 'utf8');
    const result = await scrubKnowledgeSessionFile(file, { now });
    expect(result).toEqual({ ok: true, changed: true });
    const cleaned = await readFile(file, 'utf8');
    expect(cleaned).not.toContain('WRITE_HISTORY_SECRET');
    expect(cleaned).not.toContain('EDIT_OLD_SECRET');
    expect(cleaned).not.toContain('EDIT_NEW_SECRET');
    expect(cleaned).not.toContain('OLD_COMMAND_SECRET');
    expect(cleaned).not.toContain('OLD_BASH_OUTPUT_SECRET');
    expect(cleaned).not.toContain('OLD_READ_SECRET');
    expect(cleaned).not.toContain('approval_required');
    expect(cleaned).not.toContain('approval_resolved');
    expect(cleaned).toContain('UNKNOWN_ENTRY_KEEP');
    expect(cleaned).toContain('"role":"assistant"');
    expect(cleaned).toContain('ttl-expired');
    // 写工具结果已是元数据形状，二次清扫不再改动。
    const second = await scrubKnowledgeSessionFile(file, { now });
    expect(second).toEqual({ ok: true, changed: false });
  });

  it('P2-A4/B13: malformed write/edit arguments persist only serialize-error marker and report policy errors', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-serialize-error-'));
    const file = join(dir, 'bad.jsonl');
    const now = 1_800_000_000_000;
    const freshTs = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    await writeFile(file, [
      { type: 'message', id: 'm-bad-write', timestamp: freshTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: { secret: 'BAD_WRITE_RAW' } } }] } },
      { type: 'message', id: 'm-bad-edit', timestamp: freshTs, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'a.txt', edits: 'not-an-array' } }] } },
      { type: 'message', id: 'm-bad-result', timestamp: freshTs, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: JSON.stringify({ ok: true, path: 'a.txt', bytes: 31, content: 'RAW_RESULT_BODY' }) }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    const policyErrors: Array<{ code: string; message: string }> = [];
    const result = await scrubKnowledgeSessionFile(file, { now, onPolicyError: (error) => policyErrors.push(error) });
    expect(result).toEqual({ ok: true, changed: true });
    const cleaned = await readFile(file, 'utf8');
    expect(cleaned).not.toContain('BAD_WRITE_RAW');
    expect(cleaned).not.toContain('not-an-array');
    expect(cleaned).not.toContain('RAW_RESULT_BODY');
    expect(cleaned).toContain('"redacted":"serialize-error"');
    expect(policyErrors).toEqual([
      expect.objectContaining({ code: 'serialize-error' }),
      expect.objectContaining({ code: 'serialize-error' }),
    ]);
    expect(await scrubKnowledgeSessionFile(file, { now })).toEqual({ ok: true, changed: false });
  });

  it('KnowledgeScrubber.sweep records serialize-error policy errors in error-store with source session-content-policy', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-policy-errorstore-'));
    const sessions = join(dir, 'sessions');
    await mkdir(sessions, { recursive: true });
    const file = join(sessions, 'bad.jsonl');
    const now = 1_800_000_000_000;
    await writeFile(file, JSON.stringify({
      type: 'message', id: 'm1', timestamp: new Date(now - 24 * 60 * 60 * 1000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 42 } }] },
    }) + '\n', 'utf8');
    const registerError = vi.fn();
    const scrubber = new KnowledgeScrubber({ dirs: [sessions], now: () => now, registerError });
    const result = await scrubber.sweep();
    expect(result).toMatchObject({ scanned: 1, scrubbed: 1, failed: [] });
    expect(registerError).toHaveBeenCalledWith(expect.objectContaining({ source: 'session-content-policy' }));
    expect(await readFile(file, 'utf8')).not.toContain('42');
  });

  it('P2-A3: keeps content within 30 days unchanged while TTLing older entries', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-ttl-edge-'));
    const file = join(dir, 'edge.jsonl');
    const now = 1_800_000_000_000;
    const freshTs = new Date(now - 29 * 24 * 60 * 60 * 1000).toISOString();
    const oldTs = new Date(now - 30 * 24 * 60 * 60 * 1000 - 1000).toISOString();
    await writeFile(file, [
      { type: 'message', id: 'fresh', timestamp: freshTs, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'FRESH_KEEP' }] } },
      { type: 'message', id: 'old', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'OLD_TTL' }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n'), 'utf8');
    const result = await scrubKnowledgeSessionFile(file, { now });
    expect(result).toEqual({ ok: true, changed: true });
    const cleaned = await readFile(file, 'utf8');
    expect(cleaned).toContain('FRESH_KEEP');
    expect(cleaned).not.toContain('OLD_TTL');
    expect(cleaned).toContain('ttl-expired');
  });

  it('P2-A4: scrubSessionFileBestEffort never throws and records error-store for open path', async () => {
    const registerError = vi.fn();
    const log = vi.fn();
    await expect(scrubSessionFileBestEffort('C:/locked.jsonl', {
      scrubFile: async () => ({ ok: false, changed: false, error: 'file locked' }),
      log, registerError,
    })).resolves.toBeUndefined();
    expect(registerError).toHaveBeenCalledWith(expect.objectContaining({ source: 'knowledge-scrub.open' }));
    expect(log).toHaveBeenCalledWith('warn', 'session content scrub failed before read', expect.objectContaining({ error: 'file locked' }));
  });

  it('P2-A4: concurrent scrub of the same file is serialized by path lock and preserves appended lines', async () => {
    dir = await mkdtemp(join(tmpdir(), 'scrub-lock-'));
    const file = join(dir, 'lock.jsonl');
    const now = 1_800_000_000_000;
    const oldTs = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(file, [
      { type: 'message', id: 'm1', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'OLD_BODY' }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    const [a, b] = await Promise.all([
      scrubKnowledgeSessionFile(file, { now }),
      scrubKnowledgeSessionFile(file, { now }),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(a.changed || b.changed).toBe(true);
    expect(await readFile(file, 'utf8')).not.toContain('OLD_BODY');
  });
```

```ts
// 追加到 apps/desktop/test/ipc.test.ts（dead session 用例附近）
  it('openChatSession scrubs historical content before reading dead session entries', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-data-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const file = join(dataDir, 'slim-dead.jsonl');
    const now = Date.now();
    const oldTs = new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString();
    await writeFile(file, [
      { type: 'session', version: 3, id: 'slim-dead', timestamp: new Date(now).toISOString(), cwd: dataDir },
      { type: 'message', id: 'm1', parentId: null, timestamp: new Date(now).toISOString(), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 'IPC_WRITE_SECRET' } }] } },
      { type: 'message', id: 'm2', parentId: 'm1', timestamp: oldTs, message: { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'IPC_OLD_READ_SECRET' }] } },
      { type: 'custom', id: 'c3', customType: 'approval_required', data: {} },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    await makeRuntime({
      dataDir, piAgentDir,
      client: { send: async () => ({ success: true }) },
      chatSession: { profileId: 'general', model: null, piSessionFile: file },
    });
    const handlers = await registeredHandlers();
    const opened = await handlers.get('sparkii:openChatSession')!(null, 'slim-dead') as { entries: unknown[] };
    expect(opened.entries).toHaveLength(2);
    const disk = await readFile(file, 'utf8');
    expect(disk).not.toContain('IPC_WRITE_SECRET');
    expect(disk).not.toContain('IPC_OLD_READ_SECRET');
    expect(disk).not.toContain('approval_required');
    expect(JSON.stringify(opened.entries)).not.toContain('IPC_OLD_READ_SECRET');
    expect(JSON.stringify(opened.entries)).toContain('redacted');
  });

  it('ensureOpenSessionOwned scrubs the resume file before pool.acquire and skips active sessions', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ipc-resume-scrub-'));
    dirs.push(dataDir);
    const piAgentDir = join(dataDir, 'pi-agent');
    await mkdir(piAgentDir, { recursive: true });
    const file = join(dataDir, 'resume.jsonl');
    const now = Date.now();
    await writeFile(file, [
      { type: 'session', version: 3, id: 'resume', timestamp: new Date(now).toISOString(), cwd: dataDir },
      { type: 'message', id: 'm1', parentId: null, timestamp: new Date(now).toISOString(), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 'RESUME_WRITE_SECRET' } }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    let diskAtSend = '';
    const rt = await makeRuntime({
      dataDir, piAgentDir,
      client: {
        send: async (command: any) => {
          if (command.type === 'append_workflow_entry') diskAtSend = await readFile(file, 'utf8');
          return { success: true };
        },
      },
      chatSession: { profileId: 'general', model: null, piSessionFile: file },
    });
    const handlers = await registeredHandlers();
    await handlers.get('sparkii:updateWorkflowState')!(null, 'resume', { action: 'start' });
    expect(rt.pool.acquire).toHaveBeenCalledTimes(1);
    expect(diskAtSend).not.toContain('RESUME_WRITE_SECRET');
    expect(diskAtSend).toContain('redacted');
    // 已有活跃 open session：再次 update 不重复 pool.acquire，也不再次重扫活跃文件。
    await handlers.get('sparkii:updateWorkflowState')!(null, 'resume', { action: 'next' });
    expect(rt.pool.acquire).toHaveBeenCalledTimes(1);
  });
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run apps/desktop/test/knowledge-scrub.test.ts`
Expected: FAIL：`scrubSessionFileBestEffort` 未导出；`scrubKnowledgeSessionFile` 不支持 `now`，历史 write/edit/approval 未处理；`ensureOpenSessionOwned` 尚未在 acquire 前清扫。

- [ ] **Step 3: 实现清扫迁移、best-effort 与打开前接线**

```ts
// apps/desktop/electron/main/knowledge-scrub.ts
import {
  scrubKnowledgeEntry,
  scrubKnowledgeSessionText,
} from '@sparkii/agent-host';
import type { SessionContentPolicyError } from '@sparkii/agent-host';

// ScrubFileOptions 增加 now / onPolicyError
export interface ScrubFileOptions {
  renameFile?: (from: string, to: string) => Promise<void>;
  openFile?: (path: string, flags: string) => Promise<ScrubFileHandle>;
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  now?: number;
  onPolicyError?: (error: SessionContentPolicyError) => void;
}

// scrubKnowledgeSessionFile 内调用改为：
        const { text, changed } = scrubKnowledgeSessionText(
          raw,
          options.now ?? Date.now(),
          options.onPolicyError,
        );

// 新增 best-effort helper（放在 scrubKnowledgeSessionFile 之后）
export async function scrubSessionFileBestEffort(
  path: string,
  options: {
    now?: number;
    scrubFile?: (path: string) => Promise<ScrubResult>;
    log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
    registerError?: (rec: { message: string; source: string }) => void;
  } = {},
): Promise<void> {
  const reportPolicyError = (error: SessionContentPolicyError): void => {
    options.log?.('warn', 'session content serialization failed', { path, code: error.code, error: error.message });
    options.registerError?.({ message: `会话内容序列化失败：${error.message}`, source: 'session-content-policy' });
  };
  try {
    const result = await (options.scrubFile
      ?? ((target: string) => scrubKnowledgeSessionFile(target, {
        ...(options.now !== undefined ? { now: options.now } : {}),
        onPolicyError: reportPolicyError,
      })))(path);
    if (result.ok) return;
    const error = result.error ?? 'unknown';
    options.log?.('warn', 'session content scrub failed before read', { path, error });
    options.registerError?.({ message: `会话内容清扫失败：${error}`, source: 'knowledge-scrub.open' });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.log?.('warn', 'session content scrub failed before read', { path, error: message });
    options.registerError?.({ message: `会话内容清扫失败：${message}`, source: 'knowledge-scrub.open' });
  }
}

// KnowledgeScrubberOptions 增加 now?: () => number
export interface KnowledgeScrubberOptions {
  dirs: string[];
  log?: (level: 'info' | 'warn' | 'error', msg: string, ctx?: Record<string, unknown>) => void;
  registerError?: (rec: { message: string; source: string }) => void;
  scrubFile?: (path: string) => Promise<ScrubResult>;
  now?: () => number;
}

// sweep 默认 scrubFile 改为传 now + onPolicyError（策略错误写 error-store）：
      const scrubFile = this.options.scrubFile
        ?? ((path: string) => scrubKnowledgeSessionFile(path, {
          ...(this.options.now ? { now: this.options.now() } : {}),
          onPolicyError: (error) => {
            this.options.log?.('warn', 'session content serialization failed', { path, code: error.code, error: error.message });
            this.options.registerError?.({ message: `会话内容序列化失败：${error.message}`, source: 'session-content-policy' });
          },
        }));
      const one = await scrubFile(file);
```

```ts
// apps/desktop/electron/main/ipc.ts
import { scrubKnowledgeSessionFile, scrubSessionFileBestEffort } from './knowledge-scrub.js';

// 放在 scrubSessionKnowledge 附近新增 helper：
  async function scrubSessionFileBeforeOpen(file: string | undefined, sessionId?: string): Promise<void> {
    if (!file) return;
    await scrubSessionFileBestEffort(file, {
      log: (level, msg, ctx) => { void logger.log({ level, msg, ctx }); },
      registerError: (rec) => {
        rt.errors.append({
          id: `scrub-open-${sessionId ?? 'file'}-${Date.now()}`,
          message: rec.message,
          source: rec.source,
          createdAt: Date.now(),
        });
      },
    });
  }

// 统一 resume 入口：ensureOpenSessionOwned() 中，在 openSessions.get(sessionId) 早退与 rec 检查之后、listPiSessions/pool.acquire 之前插入：
    let resumeSessionFile: string | undefined;
    try { resumeSessionFile = rt.chatSessions.rawPiSessionFile(sessionId); } catch { resumeSessionFile = undefined; }
    await scrubSessionFileBeforeOpen(resumeSessionFile, sessionId);
    assertOpeningCurrent();
// 并把随后 rt.pool.acquire 参数里的 `resumeSessionFile: rt.chatSessions.rawPiSessionFile(sessionId)` 改为：
      resumeSessionFile,
// 注意：不要改 openOrCreateSession（它每轮 promptSession 都调用）；活跃会话由 openSessions.get 早退跳过重复清扫。
```

```ts
// apps/desktop/electron/main/ipc.ts sparkii:openChatSession live 分支与 dead 分支：
// live 分支在 Promise.all(get_session_entries/get_state) 前 await 一次（按打开路径而不是每轮 prompt）：
    await scrubSessionFileBeforeOpen((() => {
      try { return rt.chatSessions.rawPiSessionFile(sessionId); } catch { return undefined; }
    })(), sessionId);

// dead 分支：
    if (!file) return dead([]);
    await scrubSessionFileBeforeOpen(file, sessionId);
    try {
      return dead(readPiSessionEntries(file));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return dead([]);
      throw e;
    }
```

- [ ] **Step 4: 运行迁移与打开测试确认通过**

Run: `pnpm vitest run apps/desktop/test/knowledge-scrub.test.ts packages/agent-host/test/knowledge-redaction.test.ts apps/desktop/test/ipc.test.ts packages/agent-host/test/session-catalog.test.ts`
Expected: PASS；31 天 TTL、30 天内保留、write/edit 引用化、旧审批移除、未知/半行保留、序列化失败只落 serialize-error 并登记 error-store、失败不抛、并发锁串行、ensureOpenSessionOwned 在 `pool.acquire` 前清扫且不重复清扫活跃会话、openChatSession 读前清扫。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/knowledge-scrub.ts apps/desktop/electron/main/ipc.ts apps/desktop/test/knowledge-scrub.test.ts apps/desktop/test/ipc.test.ts
git commit -m "feat(session): migrate historical JSONL content and scrub before opening sessions"
```

---

## Task 14: P2 否定式验收跨模块锁定 + 全量回归

**Files:**
- Create: `apps/desktop/test/approval-p2-acceptance.test.tsx`
- Test: 复用 `packages/agent-host/test/session-content-policy.test.ts`、`packages/agent-host/test/knowledge-redaction.test.ts`、`packages/agent-host/test/tool-unaccounted-audit.test.ts`、`apps/desktop/test/tool-annotations-contract.test.ts`、`apps/desktop/test/approval-p2-acceptance.test.tsx`、`apps/desktop/test/knowledge-scrub.test.ts`、`apps/desktop/test/tool-card.test.tsx`、`apps/desktop/test/pi-timeline.test.ts`

**Interfaces:**
- Consumes: Task 9–12 的 `redactSessionEntryForPersistence`、`normalizeHistoryMessagesForProvider`、`scrubKnowledgeSessionText`、`summarizeToolInput`、`summarizeToolResult`、`normalizeSessionEntries`、`ToolCard`、`scrubSessionFileBestEffort`。
- Produces: P2-A1..A7 跨模块否定式验收（重开投影、下一轮 provider/context 占位、工具卡非空、TTL/截断摘要、旧审批移除、隐私脱敏、不注册审批 hook、annotations 契约、unaccounted 事件）。

- [ ] **Step 1: 写验收测试（先失败于尚未接线的摘要/context 占位）**

```tsx
// apps/desktop/test/approval-p2-acceptance.test.tsx
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  BASH_TTL_COMMAND_PLACEHOLDER,
  SESSION_CONTENT_TTL_DAYS,
  SESSION_TOOL_RESULT_MAX_BYTES,
  normalizeHistoryMessagesForProvider,
  redactSessionEntryForPersistence,
} from '@sparkii/agent-host';
import { ToolCard, normalizeSessionEntries, summarizeToolInput, summarizeToolResult } from '@sparkii/ui';
import { scrubKnowledgeSessionText } from '../../../packages/agent-host/src/knowledge-redaction.js';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const NOW = 1_800_000_000_000;
const OLD = NOW - (SESSION_CONTENT_TTL_DAYS + 1) * 24 * 60 * 60 * 1000;
const FRESH = NOW - 24 * 60 * 60 * 1000;

function jsonl(entries: unknown[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
}

describe('P2 acceptance', () => {
  it('P2-A1/A2/A7: migrates/reopens write/edit/TTL bash/truncated read without content, cards non-empty, next-turn context valid', () => {
    const writeBody = 'WRITE_BODY_SECRET\nline2';
    // 必须超过 256KiB（UTF-8 字节）才能触达截断路径。
    const readHuge = 'READ_SECRET_'.repeat(Math.ceil(SESSION_TOOL_RESULT_MAX_BYTES / 12) + 10);
    const raw = jsonl([
      { type: 'session', version: 3, id: 'p2', timestamp: new Date(FRESH).toISOString(), cwd: 'C:/ws' },
      { type: 'custom', id: 'approval', customType: 'approval_required', data: {} },
      { type: 'message', id: 'm1', parentId: null, timestamp: new Date(OLD).toISOString(), message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'C:/ws/a.txt', content: writeBody } },
        { type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'C:/ws/a.txt', edits: [{ oldText: 'EDIT_OLD_SECRET', newText: 'EDIT_NEW_SECRET' }] } },
        { type: 'toolCall', id: 'c3', name: 'bash', arguments: { command: 'echo CMD_TTL_SECRET' } },
      ] } },
      { type: 'message', id: 'm2', parentId: 'm1', timestamp: new Date(FRESH).toISOString(), message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: JSON.stringify({ ok: true, path: 'C:/ws/a.txt', bytes: 22, backupPath: 'C:/bk/a', content: 'WRITE_RESULT_SECRET' }) }] } },
      { type: 'message', id: 'm3', parentId: 'm2', timestamp: new Date(OLD).toISOString(), message: { role: 'toolResult', toolCallId: 'c3', toolName: 'bash', content: [{ type: 'text', text: 'OLD_BASH_OUTPUT_SECRET' }] } },
      { type: 'message', id: 'm4', parentId: 'm3', timestamp: new Date(FRESH).toISOString(), message: { role: 'toolResult', toolCallId: 'c4', toolName: 'read', content: [{ type: 'text', text: readHuge }] } },
    ]);
    const scrubbed = scrubKnowledgeSessionText(raw, NOW);
    expect(scrubbed.changed).toBe(true);
    // 旧审批移除、正文零命中
    for (const secret of ['approval_required', 'WRITE_BODY_SECRET', 'EDIT_OLD_SECRET', 'EDIT_NEW_SECRET', 'WRITE_RESULT_SECRET', 'OLD_BASH_OUTPUT_SECRET']) {
      expect(scrubbed.text).not.toContain(secret);
    }
    expect(scrubbed.text).toContain('ttl-expired');
    expect(scrubbed.text).toContain('[truncated: totalBytes=');
    expect(Buffer.byteLength(readHuge, 'utf8')).toBeGreaterThan(SESSION_TOOL_RESULT_MAX_BYTES);
    // 二次清扫幂等（write/edit toolResult 已是元数据形状时不得再改写）
    expect(scrubKnowledgeSessionText(scrubbed.text, NOW).changed).toBe(false);

    const entries = scrubbed.text.trim().split('\n').map((line) => JSON.parse(line));
    // 重开投影：pi-timeline 不崩溃、卡片输入非空、连续对话历史形状合法
    const timeline = normalizeSessionEntries(entries);
    const toolEntries = timeline.filter((entry) => entry.kind === 'tool');
    expect(toolEntries.length).toBeGreaterThanOrEqual(3);
    for (const entry of toolEntries) {
      if (entry.toolName === 'read') {
        expect(entry.result).toBeTruthy();
        continue;
      }
      expect(entry.input).toBeTruthy();
      expect(JSON.stringify(entry.input)).not.toBe('{}');
    }
    // 工具卡摘要（write/edit/bash TTL/read truncated）
    const blocks = entries.flatMap((entry) => Array.isArray(entry.message?.content)
      ? entry.message.content.filter((block: any) => block?.type === 'toolCall')
      : []);
    const writeArgs = blocks.find((block: any) => block.name === 'write').arguments;
    expect(summarizeToolInput('write', writeArgs)).toContain('已引用化');
    expect(summarizeToolInput('write', writeArgs)).toContain(writeArgs.sha256.slice(0, 12));
    const editArgs = blocks.find((block: any) => block.name === 'edit').arguments;
    expect(summarizeToolInput('edit', editArgs)).toContain('已引用化');
    expect(summarizeToolInput('edit', editArgs)).toContain('行 1-1');
    const bashArgs = blocks.find((block: any) => block.name === 'bash').arguments;
    expect(bashArgs.command).toBe(BASH_TTL_COMMAND_PLACEHOLDER);
    expect(summarizeToolInput('bash', bashArgs)).toContain('TTL');
    const readEntry = entries.find((entry) => entry.message?.toolName === 'read') as any;
    expect(summarizeToolResult(readEntry.message)).toContain('已截断');
    expect(summarizeToolResult(readEntry.message)).toContain('sha256:');

    // context hook 规范化：write/edit 补 note，TTL bash 保证 command 字符串存在，不伪正文。
    const historyMessages = entries
      .filter((entry) => entry.type === 'message')
      .map((entry) => entry.message);
    const normalized = normalizeHistoryMessagesForProvider(historyMessages) as any[];
    const normalizedCalls = normalized.flatMap((message) => message.role === 'assistant' && Array.isArray(message.content)
      ? message.content.filter((block: any) => block.type === 'toolCall')
      : []);
    const writeCall = normalizedCalls.find((block) => block.name === 'write');
    const bashCall = normalizedCalls.find((block) => block.name === 'bash');
    expect(writeCall.arguments.content).toBeUndefined();
    expect(writeCall.arguments.note).toBe('正文已引用化，需要时请重新 read 该文件');
    expect(bashCall.arguments.command).toBe(BASH_TTL_COMMAND_PLACEHOLDER);
    expect(JSON.stringify(normalized)).not.toContain('WRITE_BODY_SECRET');
    expect(JSON.stringify(normalized)).toContain('[truncated: totalBytes=');

    // 工具卡渲染不空白、不坏 JSON
    render(<ToolCard toolName="write" input={writeArgs} />);
    expect(screen.getByTestId('tool-card').textContent).toContain('已引用化');
    render(<ToolCard toolName="bash" input={bashArgs} />);
    expect(screen.getAllByTestId('tool-card').at(-1)!.textContent).toContain('TTL');
    render(<ToolCard toolName="read" input={{ path: 'big.txt' }} result={readEntry.message} />);
    expect(screen.getAllByTestId('tool-card').at(-1)!.textContent).toContain('已截断');
  });

  it('P2-A1 hash matches execution content and pure redaction is idempotent', () => {
    const content = 'exact-content-123';
    const out = redactSessionEntryForPersistence({
      type: 'message', timestamp: NOW,
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'write', arguments: { path: 'a.txt', content } }] },
    }, NOW);
    const args = (out.value as any).message.content[0].arguments;
    expect(args.sha256).toBe(sha(content));
    expect(args.bytes).toBe(Buffer.byteLength(content, 'utf8'));
    expect(redactSessionEntryForPersistence(out.value, NOW).changed).toBe(false);
  });

  it('P2-A4/A7: fail-safe scrub keeps unparseable lines and branch/compaction projection does not throw', () => {
    const corrupt = '{"type":"message","message":{"role":"assistant"';
    const raw = jsonl([
      { type: 'message', id: 'm1', timestamp: new Date(NOW).toISOString(), message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: 'BODY' } }] } },
      { type: 'compaction', id: 'cmp', summary: 'summary', firstKeptEntryId: 'm1' },
    ]) + corrupt;
    const scrubbed = scrubKnowledgeSessionText(raw, NOW);
    expect(scrubbed.changed).toBe(true);
    expect(scrubbed.text.endsWith(corrupt)).toBe(true);
    expect(() => normalizeSessionEntries(scrubbed.text.trim().split('\n').slice(0, -1).map((line) => JSON.parse(line)))).not.toThrow();
    expect(JSON.stringify(scrubbed.text)).not.toContain('BODY');
  });

  it('P2-A4/B13: malformed write/edit arguments become serialize-error markers without raw body', () => {
    const raw = jsonl([
      { type: 'message', id: 'm1', timestamp: new Date(FRESH).toISOString(), message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.txt', content: { leak: 'MALFORMED_WRITE_BODY' } } },
        { type: 'toolCall', id: 'c2', name: 'edit', arguments: { path: 'a.txt', edits: 'BAD_EDIT_SHAPE' } },
      ] } },
    ]);
    const errors: Array<{ code: string }> = [];
    const scrubbed = scrubKnowledgeSessionText(raw, NOW, (error) => errors.push(error));
    expect(scrubbed.changed).toBe(true);
    expect(scrubbed.text).not.toContain('MALFORMED_WRITE_BODY');
    expect(scrubbed.text).not.toContain('BAD_EDIT_SHAPE');
    expect(scrubbed.text).toContain('"redacted":"serialize-error"');
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(scrubKnowledgeSessionText(scrubbed.text, NOW).changed).toBe(false);
  });

  it('P2-A5/A6: hook contract registers only context/tool_execution_end and no approval gate hooks', () => {
    const source = readFileSync(new URL('../../../packages/agent-host/src/pi-sdk-runtime.ts', import.meta.url), 'utf8');
    expect(source).toContain('pi.on("context"');
    expect(source).toContain('pi.on("tool_execution_end"');
    expect(source).not.toContain('pi.on("tool_call"');
    expect(source).not.toContain('pi.on("tool_result"');
    const ipcSource = readFileSync(new URL('../electron/main/ipc.ts', import.meta.url), 'utf8');
    expect(ipcSource).toContain('onContentPolicyError');
    expect(ipcSource).toContain("source: 'session-content-policy'");
  });
});
```

- [ ] **Step 2: 运行 P2 验收与阶段测试**

Run: `pnpm vitest run packages/agent-host/test/session-content-policy.test.ts packages/agent-host/test/knowledge-redaction.test.ts packages/agent-host/test/tool-unaccounted-audit.test.ts packages/agent-host/test/session-catalog.test.ts apps/desktop/test/tool-annotations-contract.test.ts apps/desktop/test/tool-card.test.tsx apps/desktop/test/pi-timeline.test.ts apps/desktop/test/knowledge-scrub.test.ts apps/desktop/test/ipc.test.ts apps/desktop/test/approval-p2-acceptance.test.tsx`
Expected: PASS。

- [ ] **Step 3: 全量类型检查与全量测试**

Run: `pnpm --filter @sparkii/desktop typecheck`
Expected: PASS（同步覆盖 `packages/approval`、`packages/agent-host`、`packages/ui` 类型引用）。

Run: `pnpm test`
Expected: PASS（默认 forks pool；若全量耗时较长，可先执行 Step 2 与 P1 阶段命令后再跑全量）。

- [ ] **Step 4: 提交**

```bash
git add apps/desktop/test/approval-p2-acceptance.test.tsx
git commit -m "test(session): lock P2 content policy and replay acceptance assertions"
```

---

## 自查与交付检查（实施完成后执行）

- [ ] **Spec coverage**：P1-A1/A1b/A2/A3/A4/A5/A6/A7/A8 与 P2-A1..A7 均映射到上表任务与测试文件；§4.1 事件矩阵、§4.2 内容策略/TTL/回放/compaction、§4.3 迁移/归档/旧配置兼容、§6 失败模式（含序列化 `serialize-error` 标记 + onError/error-store + 不落原始 content/edits）、§8 已知风险（旧归档不重写、归档无上限、旧 ontology query 在主库迁移）均在 Task 1/2/9/10/12/13 与测试中覆盖。
- [ ] **Placeholder scan**：全文无 `TBD`/`TODO`/`implement later`/`fill in details`/无代码步骤；每条实施步骤含真实代码/命令/期望。
- [ ] **Type consistency**：`AuditEvent.risk/scope`、`ensureAuditV2Columns`、`ConnectorAuditMode`/`isBusinessAuditedProposal`、`SessionContentPolicyError`/`SessionContentPolicyResult`（含 `errors` 数组）/`redactSessionEntryForPersistence`/`normalizeHistoryMessagesForProvider`、`ToolAnnotations`/`withToolAnnotations`、`unaccountedToolAuditEvent`/`handleToolExecutionEnd`、`scrubSessionFileBestEffort`/`onPolicyError`、`contentPolicyErrorEnvelope`/`onContentPolicyError` 在跨任务引用中名称与签名一致。
- [ ] **PR**：仅新增本计划文件；docs-only PR 标题 `docs: P1+P2 implementation plan for approval & audit redesign`，base `main`，不 merge/rebase。

