# P0 Implementation Plan for Approval & Audit Redesign

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> 本计划使用 `superpowers:writing-plans` skill 产出，只新增此文件（docs-only PR），不包含任何代码改动。

**Goal:** 按 `docs/superpowers/specs/2026-12-24-approval-audit-redesign-design.md` 的 P0 范围，落地通用智能体信任边界、单一决策引擎（本地 + shell）、审批记忆、高危二次确认、scope-aware 执行器、shell 启用、UI 收敛、旧审批清理、死配置撤除、`proposal.created` 去正文，并固化 P0b 的统一动作契约。

**Architecture:** Main 是唯一决策权威：`RuntimeActionRequest → ActionNormalizer（可信描述符 + high-risk 分类）→ evaluatePolicy（唯一 allow/ask/deny）→ ApprovalGate（仅待决状态/UI 传输）→ workspace-executor / host-shell`。本地守卫只做身份/reparse/保留目录/硬链接/内容约束，不再按 workspace 根裁决；执行器通过 Main-only `ExecutionAuthorization` 校验高危及 payload 绑定。渲染层收敛为 `ApprovalInbox`/`ApprovalCard`/`HighRiskApprovalDialog`/`ApprovalDrawer`，倒计时读 `proposal.timeoutMs`。

**Tech Stack:** TypeScript 6、Electron Main（Node 22 ESM）、React 19 renderer、vitest 4（root `vitest.config.ts`，`packages/**/test/**/*.test.ts` 与 `apps/**/test/**/*.test.{ts,tsx}`）、pnpm 9、Zod（`@sparkii/config`）、SQLite（`@sparkii/approval`，本计划只改 `gate.ts` 审计摘要，不动表结构）。

**Spec:** `docs/superpowers/specs/2026-12-24-approval-audit-redesign-design.md`（PR #168，架构 R4 PASS；本计划以 R4 修正后的口径为准。若 `main` 尚无该文件，执行前先以 `git show origin/YueDJ/docs-approval-audit-spec:docs/superpowers/specs/2026-12-24-approval-audit-redesign-design.md` 核对或等待 PR #168 合并）。

## Global Constraints

- 唯一权威决策：Main 的 `RuntimeActionRouter` + `ActionNormalizer` + `evaluatePolicy`；禁止在 Pi extension（`tool_call`/`tool_result`）或渲染层新增第二道审批闸。P0 只用 Pi 1.11.0 既有能力，不注册审批 hook。
- 判定顺序（固定，R4 修正版）：`hardDeny（critical / hardDenyReason / trustAnchor alias）→ 高危凭据/配置文件段名模式（对 workspace/input/scratch/trusted/external 一律生效）→ TaskGrant 本体资源（仅 <dataDir>/tasks/<taskId>/scratch 豁免 <dataDir> 根高危，不豁免凭据/配置模式）→ 其他高危根 → trusted/external/记忆授权`。`planMode` 与 `platformReady` 在 allow 之前拒绝（`planMode` 只读）；`fs.write` + `scope==='external'` 必须显式 ask（不是 deny，也不是 allow）。
- 高危目录/高危凭据目标：只做高危二次确认（每次必问），绝不硬拒绝；不能加入信任目录、不能「本会话允许」、红色警示、必须二次点击确认。硬拒绝仅：盘符/卷根、用户主目录根、工作区根本身/父目录、`.sparkii`、reparse/symlink/junction、硬链接别名（`linkCount > 1`）、灾难命令、workspace/input 落入任意保护根的准入。
- 未授权外部目录写：弹一次 App 内确认，按钮固定为 `拒绝` / `仅本次` / `信任此目录`；不得出现「本会话允许此目录」。外部只读继续按 2026-12-01 口径 allow（0 ask，不再被本地守卫以 `OUTSIDE_WORKSPACE` 拒绝）。
- 信任目录存储键：`settings.json` 的 `approvalTrustedDirs: Array<{ path: string; addedAt: number; source: 'settings' | 'approval-card' }>`；撤销后下一次动作立即重新判断（内存缓存写穿，不读旧快照）。拒绝添加文件系统根、盘符根、用户主目录根、高危目录本身/其内路径、工作区根及其父目录、不存在或非目录、reparse。
- 审批记忆：本会话只能记住非高危、非 `requireApproval` 的普通 shell（`memoryEligible:'session-shell'`）与非路径外部工具写（`memoryEligible:'session-tool'`）；任何 `git` 命令（含 `git status`）不进入 session 记忆，每次至少普通 ask；高危永远不进入记忆。
- 写操作：所有结构化写走共享 `atomic-file.ts`（同目录 `.<basename>.sparkii-<uuid>.tmp` → writeFile → fsync → rename，失败清理临时文件且原文件字节不变）；覆盖已有文件前经共享 `workspace-backup.ts` 备份到 `<dataDir>/workspace-backups/<sessionId>/<actionId>/<sha256(canonicalPath) 前 16 位>-<basename>`，备份失败中止并返回 `BACKUP_FAILED`；保留 7 天（`WORKSPACE_BACKUP_TTL_DAYS = 7`），Main 启动后 8 秒空闲清扫。
- `ExecutionAuthorization`（Main-only，定义在 `packages/approval/src/security/types.ts`）：`{ approvedHighRisk: boolean; actionId: string; approvedPayloadHash: string }`；不进入 `RuntimeActionRequest`/action payload；执行器校验 `auth.actionId === action.id`、`auth.approvedPayloadHash === action.payloadHash`，高危机路径缺 `approvedHighRisk:true` 返回 `HIGH_RISK_UNAPPROVED`。
- shell：启用通用智能体 `bash`；安全白名单按「命令 + 子命令/参数枚举」严格判定，未知 flag 一律不 allow；禁止自动 allow 任何 `git` 命令；`echo` 不在白名单；`Job Object` 只负责进程树终止，不是文件系统沙箱；env 白名单不变（`HOST_SHELL_ENV_ALLOWLIST`）。`payload.timeout` 字段名与 Pi bash 的 timeout 对齐。
- 审计（P0 只做以下改动）：`gate.ts` 的 `proposal.created` `payloadSummary` 从 `summarizePayload(p.payload)` 改为仅 `{ toolName, targetSystem }` 元数据（不写命令/文件内容/payload JSON）；shell 决策审计 `payload_summary` 仅存 `{ ruleId, reason, commandSha256, commandLength, cwdKey }`；信任目录新增/移除写 `trust-dir.added`/`trust-dir.removed`；session 记忆授予写 `approval.session-granted`。`action.allowed`/`action.executed` 双行、区内零行、归档迁移、导出按筛选、事件矩阵其余项按 spec §7 属 P1，本计划不实施（只在 Follow-ups 标注依赖）。P0 不修改 `audit` 表结构。
- UI：倒计时仅用 `proposal.timeoutMs`，缺失回落 `DEFAULT_APPROVAL_TIMEOUT_MS = 300_000`（定义在 `packages/approval/src/proposal.ts`），全仓不再出现 `120000` 倒计时默认值；高危模态文案固定包含「高风险操作，可能影响应用数据/系统/凭据，每次都会再次询问」；高危卡不渲染「本会话允许」「信任此目录」。
- 死配置：`autoApprove`、`highRiskDoubleConfirm`、`approvalTimeoutMs`、`permissionModes.reviewer`、`defaultPermissionMode`、`allowedPermissionModes`、`workspaceBoundary`、`mode` 读取时忽略并给默认值；下次保存移除；高危二次确认不可关闭；撤掉 `PermissionModeSelect`/reviewer 链路与相应 IPC。
- 旧审批 custom entry（`approval_required`/`approval_resolved`）：P0 不再写、不再渲染；在 `session-catalog.ts` 与 `normalize.ts` 投影层过滤；不删除历史 JSONL 文件（P2 清扫）。
- 旧审批工具动作 `proposal.*` 退役、`requestExportReport`/`workflow.approval` 的 `proposal.*` 过渡期保留、`connector.*`/`gateway.*`/`tool.read` 等 provenance 保留：P0 只按 spec §4.1 矩阵执行 `proposal.created` payloadSummary 改动；Gate 不再为 `executionMode:'caller'` 写 `proposal.*` 属 P1 实施项（见 Follow-ups），P0 不提前改动以免影响现有审批 UI/测试。
- P0b 边界（不在 P0 实施，但 P0 固化契约）：`connector-action-executor` 实现、`report.export` 保存路径二次分类/CAS/高危二次确认/覆盖预览/备份/原子写全流程、`requestExportReport` 返回 `{ok:false,approved:false,error}` 形状与 renderer 错误展示、`decideApproval` 去执行化、`pi-runtime-tools.ts` 移除 `propose` 旁路、workflow tool step 收口、专用智能体逐 profile 迁移、`profile/security/approval.yaml` 的 `requireApproval` 清空与 `memory_forget` 接入，均留 P0b；P0 只落 `resourceArgs`/`deferredTarget`/`connector.invoke`/`ConnectorActionExecutor` 接口与 `report.export` 无 path 归一化契约（Task 18）。
- 本计划不改 `docs/superpowers/specs/2026-12-24-approval-audit-redesign-design.md`（PR #168 独立评审）。
- 全量命令基线：`pnpm typecheck`（递归执行 `apps/desktop` 的 `tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.electron.json`）、`pnpm test`（root vitest 全量 343+ 测试文件）、`pnpm --filter @sparkii/desktop test` 等；单文件用 `pnpm vitest run <path>`（在仓库根执行）。

## 范围与 P0/P0b 边界

| 能力 | P0 本计划 | P0b（后续独立 spec/plan） |
| --- | --- | --- |
| 信任边界（高危/硬拒绝拆分、凭据段名优先、scratch 豁免、trusted 目录、外部写一次确认） | 落地（Task 1–3,5,7,9,11,12） | 无 |
| 本地守卫收口、edit 不再额外 read、外部读 0 ask | 落地（Task 13） | 无 |
| 通用智能体 shell 启用 + 安全白名单 + Job Object 兜底 | 落地（Task 4,13） | 无 |
| 审批记忆（会话级 shell、信任目录持久） | 落地（Task 7,8,9,11） | 非路径外部工具「本会话允许此工具」由 `memoryEligible:'session-tool'` 预留 |
| 高危二次确认 UI + 倒计时 profile timeout | 落地（Task 10,14） | 无 |
| 审批 UI 收敛、删旧组件、HomeView 入口 | 落地（Task 14–17） | `requestExportReport` 错误展示与返回形状（P0b） |
| 撤 permissionMode/reviewer/死配置 | 落地（Task 16） | 无 |
| 旧审批 custom entry 不渲染 | 落地（Task 17） | JSONL 物理清扫（P2） |
| 事件归属矩阵 | 计划内列矩阵；P0 只改 `proposal.created` payloadSummary 与新增 P0 授权审计（Task 10,11） | 工具动作 `proposal.*` 退役、`action.allowed/executed` 收敛、字段/迁移/导出按筛选（P1） |
| 共享原子写/备份 | `atomic-file.ts`、`workspace-backup.ts`、启动清扫（Task 6） | `connector-action-executor` 复用（P0b） |
| `scope-aware workspace-executor` + `ExecutionAuthorization` | 落地（Task 6/7/8/9） | `connector-action-executor` 复用同一授权类型（P0b） |
| 统一 action 契约 | 固化类型/接口/`report.export` 无 path 归一化/审计模式矩阵（Task 18） | `connector-action-executor.ts` 实现、`report.export` 完整执行流程、profile 迁移、`requireApproval` 方案甲验证（P0b） |

### R4 十条非阻塞注意项收编位置

| R4 # | 注意项 | 本计划收编 |
| --- | --- | --- |
| 1 | P0b 验收表 P0b-A7/A8 间空行导致渲染断表 | 记录在「Follow-ups（P0b/P1/P2 依赖）」：P0b spec 修订时删除空行；不在本 docs-only PR 修改 spec |
| 2 | `Proposal` 字段补 `parentProposalId` | Task 10 增加 `parentProposalId?: string`（同时增加 `parentActionId?: string` 供 engine-action 二次确认匹配，见 Task 18 契约）；`ApprovalInbox.isPendingProposal` 保持兼容（忽略新字段）；UI/审计对关联 proposal 的处理列入 Follow-ups P0b |
| 3 | `ExecutionAuthorization` 与 `report.export` CAS 绑定时机 | P0 执行器固定校验 `actionId + approvedPayloadHash`（Task 6/8）；Follow-ups P0b 明确：engine-action 在 `updateApprovedPayload` 后由 router/executor 重新构造绑定新 payloadHash 的 auth；business-proposal 在 Main 内 `executeApprovedExport` 构造并校验 Main-only auth，不交给 Runtime |
| 4 | engine-action 二次确认的 request/proposal 关联 | Task 10 增加 `parentActionId?: string`；Follow-ups P0b 固定：二次确认新建 pending proposal（新 id/requestId，`parentActionId` 指向原 actionId），`validateApproval` 双绑且原 approved proposal 不被覆盖 |
| 5 | `evaluatePolicy` 外部写与 planMode 顺序 | Task 5 显式实现 `planMode` 在 allow 前拒绝；`fs.write + scope external` 显式 ask `platform.external-write`；测试列入 Task 5 |
| 6 | preload/renderer `requestExportReport` 返回类型 | P0 不改（P0 保留现有业务 proposal 执行链）；Follow-ups P0b 修改 `preload/api-types.ts`、`api.ts`、`App.tsx` 与渲染层错误展示；Task 18 先固化 `ConnectorExportResult` 类型 |
| 7 | `connector-action-executor` 首条文案歧义 | Task 18 的 `CONNECTOR_AUDIT_EVENTS` 注释锁死：engine-action 的 `action.approved` 已由引擎批准时写入，executor 成功不重复写 `action.approved`；business-proposal 成功只写 `proposal.executed` + `connector.*` |
| 8 | git 普通 ask 与 session shell 记忆组合 | Task 4 对所有 git 命令输出 `sessionEligible:false`；Task 5/8 只对 `memoryEligible==='session-shell'` 走 session 记忆；测试列入 Task 4/8 |
| 9 | owner 待确认项 | 本计划开头「开工前门禁」：owner 确认 P0/P0b 分期、外部读沿用 12-01、区内 CRUD 0 行审计口径、旧归档隐私残留接受后再进入实施 |
| 10 | trusted 目录变更缓存一致性 | Task 11 的 `TrustedDirStore` 内存写穿（add/remove 先更新内存列表再持久化，失败回滚），normalizer/executor 每次调用 `trustedDirs()` 读当前列表；测试列入 Task 11/12 |

### 开工前门禁（owner 决策，不是评审阻塞）

1. owner 确认 spec 状态行中的 P0/P0b 分期（connector/外部工具统一覆盖在 P0b 交付，P0 不声称满足 owner 定稿第 2 条全部范围）。
2. owner 确认外部读继续按 2026-12-01 口径 allow（只读不弹窗）。
3. owner 确认「区内/信任目录 CRUD 安全审计 0 行」由 P1 落地；P0 期间 `action.allowed`/`action.executed` 现状保留，不把 P1 验收当 P0 完成条件。
4. owner 确认旧归档库隐私残留接受（spec §8 10b）；P0 不改写旧归档。

## 文件结构（P0 新增与主要修改）

**新增（Main / approval / agent-host）**
- `packages/approval/src/security/high-risk.ts`：段名级凭据/配置模式与高危根分类纯函数；`resolveProtectedRootRiskClass()`。
- `packages/approval/src/security/connector-contract.ts`：P0b 动作契约类型（`ConnectorAuditMode`、`ConnectorExportResult`、`ConnectorActionExecutor`、`CONNECTOR_AUDIT_EVENTS`）。
- `apps/desktop/electron/main/security/shell-command-safety.ts`：shell 安全白名单与高危/灾难判定。
- `apps/desktop/electron/main/security/atomic-file.ts`：共享原子写。
- `apps/desktop/electron/main/security/workspace-backup.ts`：覆盖前备份与 7 天清扫。
- `apps/desktop/electron/main/security/approval-memory.ts`：Main 内存会话审批记忆。
- `apps/desktop/electron/main/security/trusted-dirs.ts`：信任目录校验、持久化与审计。
- `apps/desktop/electron/main/security/approval-preview.ts`：覆盖旧文件摘要/前 20 行预览、其他智能体工作区提示。

**新增（UI）**
- `apps/desktop/src/shell/SettingsPermissionsPane.tsx`：信任目录列表/添加/撤销。

**删除**
- `apps/desktop/src/trust/ApprovalCenter.tsx`
- `apps/desktop/src/trust/InlineApprovalCard.tsx`
- `apps/desktop/src/trust/PermissionModeSelect.tsx`
- `apps/desktop/src/approval/ApprovalDialog.tsx`
- `apps/desktop/agents/general/surface/approval-timeline.ts`
- `apps/desktop/electron/main/security/shell-reviewer.ts`
- `apps/desktop/electron/main/security/reviewer-policy.ts`
- `apps/desktop/electron/main/security/session-permission-mode.ts`
- `apps/desktop/electron/main/security/shell-grant-store.ts`
- `packages/approval/src/security/permission-mode.ts`
- `packages/approval/src/security/reviewer.ts`

**主要修改**
- `packages/approval/src/security/{types,policy,index}.ts`、`packages/approval/src/proposal.ts`、`packages/approval/src/gate.ts`
- `apps/desktop/electron/main/security/{action-normalizer,windows-platform,workspace-executor,document-access,profile-policy,runtime-action-router}.ts`、`packages/approval/src/security/capability-gateway.ts`
- `apps/desktop/electron/main/{runtime,ipc,settings,index,workflow}.ts`
- `packages/agent-host/src/{coding-tools,workspace-guard,workspace-tools,tool-registry,session-catalog}.ts`
- `apps/desktop/src/{App.tsx,platform/HomeView.tsx,surface/standard-chat.tsx,surface/normalize.ts,trust/*,shell/SettingsView.tsx,audit/AuditView.tsx(仅保持)}`、`apps/desktop/electron/preload/{api-types,api}.ts`、`apps/desktop/agents/{general/surface/index.tsx,bid-writing/surface/index.tsx,general/agent/prompts/system.md}`、`packages/config/src/{types,schema}.ts`、`apps/desktop/agents/*/security/approval.yaml` 注释/退役字段清理。

## 建议提交顺序与每阶段验证命令

每个 Task 一个 commit（上文各 Task Step 5），按 Task 1→19 顺序提交；若拆分支实施，可按下列阶段切 PR：

| 阶段 | 任务 | 阶段验证命令 |
| --- | --- | --- |
| A 安全边界基础 | Task 1–5 | `pnpm vitest run packages/approval/test/high-risk.test.ts packages/approval/test/security-policy.test.ts apps/desktop/test/windows-platform.test.ts apps/desktop/test/action-normalizer.test.ts apps/desktop/test/shell-command-safety.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| B 执行器/路由/信任目录/IPC | Task 6–12 | `pnpm vitest run apps/desktop/test/atomic-file.test.ts apps/desktop/test/workspace-backup.test.ts apps/desktop/test/workspace-executor.test.ts apps/desktop/test/document-access.test.ts apps/desktop/test/approval-memory.test.ts apps/desktop/test/runtime-action-router.test.ts apps/desktop/test/trusted-dirs.test.ts apps/desktop/test/approval-preview.test.ts apps/desktop/test/approval-p0-acceptance.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| C 本地守卫/shell 工具 | Task 13 | `pnpm vitest run packages/agent-host/test/coding-tools.test.ts packages/agent-host/test/workspace-tools.test.ts packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/workspace-guard.test.ts` |
| D UI 收敛/设置页/死代码清理/旧审批过滤 | Task 14–17 | `pnpm vitest run apps/desktop/test/approval-present.test.ts apps/desktop/test/approval-inbox.test.tsx apps/desktop/test/approval-trust.test.tsx apps/desktop/test/approval-shell.test.tsx apps/desktop/test/settings-permissions-pane.test.tsx apps/desktop/test/settings-view.test.tsx apps/desktop/test/settings-redesign.test.tsx apps/desktop/test/profile-policy.test.ts apps/desktop/test/bid-writing-profile.test.ts apps/desktop/test/permission-mode-conformance.test.ts apps/desktop/test/home-view.test.tsx apps/desktop/test/general-surface.test.tsx apps/desktop/test/surface-normalize.test.ts packages/agent-host/test/session-catalog.test.ts`；`pnpm --filter @sparkii/desktop typecheck` |
| E P0b 合同与全量验收 | Task 18–19 | `pnpm vitest run packages/approval/test/action-contract.test.ts apps/desktop/test/action-normalizer.test.ts`；`pnpm --filter @sparkii/desktop typecheck`；`pnpm test`（全量，forks pool；若慢/内存紧张，先跑 Task 19 Step 2 的相关测试集，再跑全量；不要用 `--pool=threads` 代替默认配置；失败时用单文件 `pnpm vitest run <file>` 复现） |

注意：`packages/approval`、`packages/agent-host`、`packages/config` 无独立 `typecheck` script，类型错误由 `pnpm --filter @sparkii/desktop typecheck`（含 `tsconfig.json` 与 `tsconfig.electron.json`）暴露；全量 `pnpm test` 会同时跑 packages 与 apps 两个 project（jsdom 用于 apps），不要在测试中依赖真实网络/本机数据目录。

## P0 否定式验收断言 → 任务 → 测试映射（一条不落，R4 修正版）

| 断言 | 任务 | 测试文件 / 测试名（关键断言） |
| --- | --- | --- |
| P0-A1 外部普通文件读 0 ask 成功、本地不报 `OUTSIDE_WORKSPACE` | Task 5（policy 外部读 allow）、Task 13（本地守卫收口）、Task 12（e2e） | `packages/approval/test/security-policy.test.ts`（external fs.read allow）；`packages/agent-host/test/tool-registry.test.ts`（真实临时外部文件 read 返回内容 + ls/grep/find 外部路径发 Main canonicalPath、不报 OUTSIDE_WORKSPACE）；`apps/desktop/test/approval-p0-acceptance.test.ts`（P0-A1 外部普通文件读 0 ask + 真实 bytes/canonicalPath） |
| P0-A2 区内 edit 仅 1 条 Main 决策、不再额外 read 授权 | Task 13 | `packages/agent-host/test/coding-tools.test.ts`（edit 只调用 1 次 `requestAction` 且 toolName 为 `edit`） |
| P0-A3 未授权外部目录写恰好 1 次确认、按钮 `拒绝/仅本次/信任此目录`、选仅本次后第 2 次仍弹、批准后实际落盘 | Task 5,7,8,9,12,14 | `apps/desktop/test/approval-p0-acceptance.test.ts`（两次写各 1 次 ask、文件内容正确）；`apps/desktop/test/runtime-action-router.test.ts`（external write ask `platform.external-write`、`once` 执行、`session`/`trust-dir` 校验）；`apps/desktop/test/approval-inbox.test.tsx`（外部写卡片按钮与 scope） |
| P0-A4 加入信任目录后连续 10 次读写落盘 0 ask；撤销后下一次写重新弹 1 次且不落盘 | Task 3,7,11,12,14,15 | `apps/desktop/test/trusted-dirs.test.ts`（add/remove 立即影响 `paths()`、非法目录拒绝、审计 `trust-dir.added/removed`）；`apps/desktop/test/approval-p0-acceptance.test.ts`（P0-A4：10 次真实写 + 10 次真实读 0 ask；撤销后写被 deny、1 次 ask、文件仍为 v9）；`apps/desktop/test/settings-permissions-pane.test.tsx`（列表/添加/撤销） |
| P0-A5 高危目录（`<dataDir>`、`C:/Windows`、`~/.ssh`、`.bashrc`）写每次红色二次确认、两次点击、不渲染记忆/信任按钮、批准后落盘、第 2 次仍弹、不能加入信任目录 | Task 1,2,3,5,7,12,14 | `apps/desktop/test/approval-p0-acceptance.test.ts`（P0-A5：临时模拟 4 类高危目标 dataDir/probe、winDir/win.ini、home/.ssh/id_rsa、home/.bashrc 各写两次均 ask high-risk、每次均内容落盘；`trustedDirs.add(winDir)` 拒绝）；`apps/desktop/test/approval-trust.test.tsx`（高危模态两次点击、无记忆/信任按钮、固定警示文案、300s/60s 秒数倒计时）；`apps/desktop/test/trusted-dirs.test.ts`（拒绝 C:/Windows、.ssh 等高危目录） |
| P0-A6 写 `<dataDir>/probe.txt` 批准前不存在、批准后内容正确、第 2 次再弹高危确认 | Task 3,5,7,12 | `apps/desktop/test/approval-p0-acceptance.test.ts`（批准前 exists=false、批准后内容匹配、第二次仍 ask high-risk）；`apps/desktop/test/workspace-executor.test.ts`（high-risk scope 需 `approvedHighRisk:true`） |
| P0-A7 硬链接凭据别名与 `.sparkii` 写硬拒绝、不弹、不执行（即使父目录在信任目录） | Task 1,3,5,7 | `packages/approval/test/high-risk.test.ts`（段名/别名分类）；`apps/desktop/test/action-normalizer.test.ts`（alias→`hardDenyReason:'alias'`+`trustAnchor:true`；`.sparkii`→`hardDenyReason:'reserved'`）；`apps/desktop/test/workspace-executor.test.ts`（alias/`.sparkii` 拒绝）；`apps/desktop/test/approval-p0-acceptance.test.ts`（信任目录内别名仍 deny） |
| P0-A8 写其他智能体工作区按外部目录弹确认、文案含「可能影响」、批准后落盘 | Task 3,5,7,12 | `apps/desktop/test/approval-preview.test.ts`（`<Documents>/Sparkii/workspaces/<agentId>/<key>` 生成「可能影响其他智能体/项目」提示）；`apps/desktop/test/approval-p0-acceptance.test.ts`（ask + 提示 + 落盘） |
| P0-A9 区内覆盖写不弹卡、备份存在可恢复、模拟失败原文件字节不变 | Task 6,7,13 | `apps/desktop/test/atomic-file.test.ts`（临时文件清理、失败原文件不变）；`apps/desktop/test/workspace-backup.test.ts`（备份路径/内容/失败 `BACKUP_FAILED`/7 天清扫）；`apps/desktop/test/workspace-executor.test.ts`（区内覆盖生成备份、异常不改原字节）；`packages/agent-host/test/coding-tools.test.ts`（`details.backupPath`） |
| P0-A9b 外部未授权覆盖写弹卡并展示旧文件摘要/预览、批准后备份可恢复、失败原字节不变 | Task 6,12 | `apps/desktop/test/approval-preview.test.ts`（大小/sha256/前 20 行）；`apps/desktop/test/approval-p0-acceptance.test.ts`（P0-A9b：外部覆盖 ask 的 preview 含旧内容 sha256/正文、批准后 backupPath 可恢复旧字节；备份失败返回 failed 且原文件仍为 old-bytes）；`apps/desktop/test/workspace-executor.test.ts` / `atomic-file.test.ts`（备份失败中止、原字节不变） |
| P0-A10 shell 可用：白名单 0 ask、git 普通 ask、`rm -rf src`/`git push` 高危确认、`rm -rf /` 硬拒绝、env 白名单、负向 flag 不得 allow | Task 4,9,12,13 | `apps/desktop/test/shell-command-safety.test.ts`（白名单正向 + git/find/grep/rg/ls 负向 + `rm -rf /` deny）；`apps/desktop/test/action-normalizer.test.ts`（bash 归一化 shellSafety/shellMeta）；`apps/desktop/test/runtime-action-router.test.ts`（安全 shell allow、普通 shell ask、high-risk ask、catastrophic deny、git 无 session 记忆）；`packages/agent-host/test/coding-tools.test.ts`（bash 发 Main 并返回输出）；`apps/desktop/test/host-shell-adapter.test.ts`（env 不含 API key） |
| P0-A11 旧 `auto_review` 按 ask 行为；UI 无模式选择器；`getPermissionModeState`/`setChatPermissionMode` IPC 与 renderer 调用全删；`resolvePermissionMode` 调用改常量 `ask` | Task 16 | `apps/desktop/test/permission-mode-conformance.test.ts`（profile 不声明模式、prompt 新口径、无 reviewer/grant 引用）；`apps/desktop/test/ipc.test.ts`（handler 不存在）；`apps/desktop/test/preload-api.test.ts`（API 键不含两模式方法）；`apps/desktop/test/task-grant-factory.test.ts`（TaskGrant.permissionMode 恒为 `ask`） |
| P0-A12 旧 `approval_required/approval_resolved` 历史工具卡在所有 surface 不再渲染为等待审批 | Task 17 | `packages/agent-host/test/session-catalog.test.ts`（readPiSessionEntries 过滤两类 custom）；`apps/desktop/test/surface-normalize.test.ts`（normalize 过滤且工具卡无 awaitingApproval）；`apps/desktop/test/general-surface.test.tsx`（不再显示等待审批/无 pending 计数） |
| P0-A13 倒计时显示 profile `timeoutMs`（general 300s），改 profile 60s 后一致 | Task 10,14 | `packages/approval/test/gate.test.ts`（proposal.timeoutMs 来自 profile）；`packages/approval/test/proposal.test.ts`（`DEFAULT_APPROVAL_TIMEOUT_MS=300_000`）；`apps/desktop/test/approval-trust.test.tsx`（300s 倒计时 + 60s profile 倒计时）；`apps/desktop/test/approval-present.test.ts` |
| P0-A14 死配置不影响/不显示：`autoApprove`/`highRiskDoubleConfirm`/`approvalTimeoutMs`；`highRiskDoubleConfirm:false` 后高危仍二次确认 | Task 5,16 | `apps/desktop/test/profile-policy.test.ts`（只返回 `requireApproval/timeoutMs`）；`packages/config/test/approval-policy.test.ts`（旧字段忽略）；`apps/desktop/test/settings-store.test.ts`（旧键 load 与写盘 JSON 均移除）；`packages/approval/test/security-policy.test.ts`（`highRiskDoubleConfirm:false` 时高危仍 ask confirm + shell reason 保留）与 `apps/desktop/test/runtime-action-router.test.ts`（high-risk 二次确认） |
| P0-A15 删旧组件后全量构建/类型检查无引用：`ApprovalCenter`、`InlineApprovalCard`、`ApprovalDialog`、`PermissionModeSelect`、`approval-timeline`、`shell-reviewer`、`runtime.ts` reviewer 创建、`ipc.ts` 取消钩子 | Task 16,17 | `pnpm typecheck`；`rg` 无引用命令（Task 17 Step）；`apps/desktop/test/permission-mode-conformance.test.ts`；`apps/desktop/test/runtime-assemble.test.ts`（无 reviewer）；`apps/desktop/test/approval-inbox.test.tsx`（无 InlineApprovalCard 引用） |
| P0-A16 本地守卫收口：外部读写与 `ls/grep/find` 搜索到达 Main、按 canonicalPath 执行；本地仅 `.sparkii`/reparse/硬链接别名/非法目标直接拒绝、不再 `OUTSIDE_WORKSPACE` | Task 13 | `packages/agent-host/test/tool-registry.test.ts`（真实临时外部文件 read 返回 hello external content，ls/grep/find 外部路径均发 Main 且无 OUTSIDE_WORKSPACE）；`packages/agent-host/test/workspace-tools.test.ts`（delete/move 外部目标发 Main）；`packages/agent-host/test/coding-tools.test.ts`（write/edit 外部路径不本地拒绝）；`packages/agent-host/test/workspace-guard.test.ts`（保留硬拒绝/移除 OUTSIDE/TRUST_ANCHOR） |
| P0-A17 写 `<scratchRoot>/a.txt` 0 ask 成功；写 `<dataDir>/settings.json` 仍高危确认 | Task 1,3,5,7,12 | `apps/desktop/test/approval-p0-acceptance.test.ts`（P0-A17/A19：scratch 普通文件 0 ask 落盘、写 `<dataDir>/settings.json` 仍 ask high-risk）；`apps/desktop/test/action-normalizer.test.ts`（scratch a.txt 无 highRiskReason、scratch `.env` 有） |
| P0-A18 读 `~/.ssh/id_rsa` 与 `<dataDir>/settings.json` 触发高危二次确认而非硬拒绝；硬链接别名仍硬拒绝 | Task 1,3,5,12 | `apps/desktop/test/approval-p0-acceptance.test.ts`（读两目标 ask high-risk、批准前不返回内容、alias deny）；`apps/desktop/test/document-access.test.ts`（P0 过渡：document.read 对高危/信任目录仍拒绝、不崩溃） |
| P0-A19 凭据/配置高危优先于本体资源/信任目录：工作区 `.env`/`.git/config`/`id_rsa` 读写高危；scratch `.env` 高危；信任目录 `.env` 高危；`<scratchRoot>/a.txt` 0 ask | Task 1,3,5,12 | `apps/desktop/test/approval-p0-acceptance.test.ts`（工作区/scratch/trusted 内凭据读写 ask high-risk；scratch a.txt 0 ask）；`apps/desktop/test/action-normalizer.test.ts`（`highRiskReason` 保留且不被 scope 洗掉）；`packages/approval/test/high-risk.test.ts` |

---

## Task 1: 高危分类器与安全类型契约

**Files:**
- Modify: `packages/approval/src/security/types.ts:1-98`
- Create: `packages/approval/src/security/high-risk.ts`
- Modify: `packages/approval/src/security/index.ts`（新增 `export * from './high-risk.js';`）
- Test: `packages/approval/test/high-risk.test.ts`

**Interfaces:**
- Consumes: 无（基础层）。
- Produces:
  - `type HardDenyReason = 'root' | 'reserved' | 'alias' | 'reparse' | 'catastrophic'`
  - `type HighRiskReason = 'app-data' | 'system' | 'startup' | 'shell-config' | 'credentials'`
  - `type ResourceScope = 'workspace' | 'input' | 'scratch' | 'external' | 'critical' | 'trusted' | 'high-risk' | 'plugin'`
  - `type ResourceKind = 'path' | 'domain' | 'connector' | 'process' | 'task' | 'connector-target' | 'memory'`
  - `type ShellSafetyTier = 'allow' | 'ask' | 'high-risk' | 'deny'`
  - `interface ShellSafetyInfo { tier: ShellSafetyTier; reason: string; sessionEligible: boolean }`
  - `interface ShellAuditMeta { commandSha256: string; commandLength: number; cwdKey: string }`
  - `interface ResourceRef` 增加 `hardDenyReason?: HardDenyReason; highRiskReason?: HighRiskReason`
  - `interface SecurityAction` 增加 `shellSafety?: ShellSafetyInfo; shellMeta?: ShellAuditMeta`
  - `interface ProtectedRoot` 增加 `riskClass?: 'deny' | 'high-risk'; highRiskCategory?: HighRiskReason`
  - `interface PolicyOutcome` 增加 `risk?: SecurityRisk; memoryEligible?: 'session-shell' | 'session-tool' | null`
  - `interface ExecutionAuthorization { approvedHighRisk: boolean; actionId: string; approvedPayloadHash: string }`
  - `classifyHighRiskSegment(canonicalPath: string): HighRiskReason | undefined`
  - `resolveProtectedRootRiskClass(root: ProtectedRoot): 'deny' | 'high-risk'`

- [ ] **Step 1: 写失败测试 `packages/approval/test/high-risk.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import {
  classifyHighRiskSegment,
  resolveProtectedRootRiskClass,
  type ProtectedRoot,
} from '../src/security/index.js';

describe('classifyHighRiskSegment', () => {
  it.each([
    'C:/ws/.env',
    'C:/ws/.env.local',
    'C:/ws/.git/config',
    'C:/ws/.git/hooks/pre-commit',
    'C:/ws/.ssh/id_rsa',
    'C:/ws/id_ed25519',
    'C:/ws/.git-credentials',
    'C:/ws/.netrc',
    'C:/ws/.mcp.json',
    'C:/ws/.codex/settings.json',
    'C:/ws/.cursor/rules.md',
    'C:/ws/.claude/settings.json',
  ])('classifies credential/config path %s as high-risk', (path) => {
    expect(classifyHighRiskSegment(path)).toBe('credentials');
  });

  it.each([
    'C:/ws/.bashrc',
    'C:/ws/.bash_profile',
    'C:/ws/.zshrc',
    'C:/ws/.profile',
    'C:/ws/.config/fish/config.fish',
    'C:/Users/me/Documents/PowerShell/Microsoft.PowerShell_profile.ps1',
    'C:/Users/me/Documents/PowerShell/Microsoft.PowerShellISE_profile.ps1',
    'C:/Users/me/Documents/PowerShell/profile.ps1',
    'C:/ws/.gitconfig',
    'C:/ws/.npmrc',
  ])('classifies shell config %s as shell-config', (path) => {
    expect(classifyHighRiskSegment(path)).toBe('shell-config');
  });

  it('does not match ordinary project names that only contain keywords', () => {
    expect(classifyHighRiskSegment('C:/ws/environment.md')).toBeUndefined();
    expect(classifyHighRiskSegment('C:/ws/src/redis_rsa.ts')).toBeUndefined();
    expect(classifyHighRiskSegment('C:/ws/src/config.ts')).toBeUndefined();
  });
});

describe('resolveProtectedRootRiskClass', () => {
  it('derives a risk class for legacy roots and keeps explicit classes', () => {
    const legacyBoundary: ProtectedRoot = { path: 'C:/Users/me', policy: 'boundary' };
    const legacyClosure: ProtectedRoot = { path: 'C:/Windows', policy: 'closure' };
    const explicit: ProtectedRoot = { path: 'C:/data', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' };
    expect(resolveProtectedRootRiskClass(legacyBoundary)).toBe('deny');
    expect(resolveProtectedRootRiskClass(legacyClosure)).toBe('high-risk');
    expect(resolveProtectedRootRiskClass(explicit)).toBe('high-risk');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/approval/test/high-risk.test.ts`
Expected: FAIL（模块 `high-risk.ts` / 新类型字段不存在，导出缺失）。

- [ ] **Step 3: 修改 `types.ts` 并新增 `high-risk.ts`**

`packages/approval/src/security/types.ts` 的新增/替换片段：

```ts
export type HardDenyReason = 'root' | 'reserved' | 'alias' | 'reparse' | 'catastrophic';
export type HighRiskReason = 'app-data' | 'system' | 'startup' | 'shell-config' | 'credentials';
export type ShellSafetyTier = 'allow' | 'ask' | 'high-risk' | 'deny';

export interface ShellSafetyInfo {
  tier: ShellSafetyTier;
  reason: string;
  sessionEligible: boolean;
}

export interface ShellAuditMeta {
  commandSha256: string;
  commandLength: number;
  cwdKey: string;
}

export type ResourceKind =
  | 'path'
  | 'domain'
  | 'connector'
  | 'process'
  | 'task'
  | 'connector-target'
  | 'memory';

export type ResourceScope =
  | 'workspace'
  | 'input'
  | 'scratch'
  | 'external'
  | 'critical'
  | 'trusted'
  | 'high-risk'
  | 'plugin';

export interface ResourceRef {
  kind: ResourceKind;
  value: string;
  identity?: string;
  parentIdentity?: string;
  scope: ResourceScope;
  /** Main-derived flag; Runtime payloads cannot set this. Only hard-link aliases keep this in P0. */
  trustAnchor?: boolean;
  hardDenyReason?: HardDenyReason;
  highRiskReason?: HighRiskReason;
}

export interface SecurityAction {
  id: string;
  subjectId: string;
  taskId: string;
  sessionId: string;
  agentId: string;
  profileId: string;
  toolName: string;
  capability: CapabilityKind;
  approvalClass: ActionApprovalClass;
  resources: ResourceRef[];
  payload: unknown;
  payloadHash: string;
  risk: SecurityRisk;
  reason: string;
  externalEffect?: string;
  hardDenyRule?: string;
  shellSafety?: ShellSafetyInfo;
  shellMeta?: ShellAuditMeta;
}

export interface PolicyOutcome {
  decision: PolicyDecision;
  ruleId: string;
  reason: string;
  risk?: SecurityRisk;
  memoryEligible?: 'session-shell' | 'session-tool' | null;
}

export interface ProtectedRoot {
  path: string;
  policy: 'boundary' | 'closure';
  riskClass?: 'deny' | 'high-risk';
  highRiskCategory?: HighRiskReason;
}

/** Main-only execution grant. Never carried by RuntimeActionRequest or action payload. */
export interface ExecutionAuthorization {
  approvedHighRisk: boolean;
  actionId: string;
  approvedPayloadHash: string;
}
```

`packages/approval/src/security/high-risk.ts`（新文件，完整实现）：

```ts
import type { HighRiskReason, ProtectedRoot } from './types.js';

const CREDENTIAL_NAMES = new Set([
  '.env',
  '.git-credentials',
  '.netrc',
  '.pypirc',
  '.mcp.json',
  'mcp.json',
  'id_rsa',
  'id_ed25519',
]);

const CREDENTIAL_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.codex', '.cursor', '.claude']);
const SHELL_CONFIG_NAMES = new Set([
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.gitconfig',
  '.npmrc',
]);
const POWERSHELL_PROFILE = /^(?:.*[_.])?profile\.ps1$/i;

function pathSegments(value: string): string[] {
  return value
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map((part) => part.toLowerCase());
}

/**
 * Segment-based credential/shell-config detection. This is intentionally
 * independent of any TaskGrant scope: a `.env` inside the workspace, scratch
 * or a trusted directory is still a high-risk target.
 */
export function classifyHighRiskSegment(canonicalPath: string): HighRiskReason | undefined {
  const segments = pathSegments(canonicalPath);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const next = segments[index + 1];
    if (segment === '.git' && (next === 'config' || next === 'hooks')) return 'credentials';
    if (segment === '.config' && next === 'gcloud') return 'credentials';
    if (segment === '.config' && next === 'fish') return 'shell-config';
    if (CREDENTIAL_DIRS.has(segment)) return 'credentials';
    if (CREDENTIAL_NAMES.has(segment) || segment.startsWith('.env.')) return 'credentials';
    if (SHELL_CONFIG_NAMES.has(segment) || POWERSHELL_PROFILE.test(segment)) return 'shell-config';
  }
  return undefined;
}

export function resolveProtectedRootRiskClass(root: ProtectedRoot): 'deny' | 'high-risk' {
  if (root.riskClass) return root.riskClass;
  return root.policy === 'closure' ? 'high-risk' : 'deny';
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run packages/approval/test/high-risk.test.ts`
Expected: PASS（全部用例绿）。

- [ ] **Step 5: 提交**

```bash
git add packages/approval/src/security/types.ts packages/approval/src/security/high-risk.ts packages/approval/src/security/index.ts packages/approval/test/high-risk.test.ts
git commit -m "feat(approval): add high-risk classifier and P0 security types"
```

---

## Task 2: Windows 保护根标注 riskClass（deny / high-risk）

**Files:**
- Modify: `apps/desktop/electron/main/security/windows-platform.ts:18-40,277-323`
- Modify: `apps/desktop/electron/main/runtime.ts:342-366`（向 `windowsProtectedRoots` 传入安装目录）
- Test: `apps/desktop/test/windows-platform.test.ts`（新文件）
- Test: `apps/desktop/test/task-grant-factory.test.ts`（断言 workspace/input 不能落入新增 high-risk 根）

**Interfaces:**
- Consumes: `ProtectedRoot.riskClass` / `highRiskCategory` / `resolveProtectedRootRiskClass()`（Task 1）；`workspace-admission.ts` 继续按 `policy` 判定（无需修改源码）。
- Produces:
  - `WindowsPlatformOptions.installDirs?: string[]`
  - `windowsProtectedRoots(opts)` 每项显式带 `riskClass`（`deny`：`home`、`volumes`；`high-risk`：`windowsDir`/`programFiles`/`programFilesX86`/`programData`/`appData`/`localAppData`/`dataDir`/`installDirs`/凭据目录/启动项），`policy` 与 `riskClass` 同步派生（`deny→boundary`，`high-risk→closure`），并带 `highRiskCategory`。

- [ ] **Step 1: 写失败测试**

`apps/desktop/test/windows-platform.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import { windowsProtectedRoots } from '../electron/main/security/windows-platform.js';
import { admitWorkspace, type WorkspacePathProbe } from '@sparkii/approval';

const opts = {
  home: 'C:/Users/me',
  windowsDir: 'C:/Windows',
  programFiles: 'C:/Program Files',
  programFilesX86: 'C:/Program Files (x86)',
  programData: 'C:/ProgramData',
  appData: 'C:/Users/me/AppData/Roaming',
  localAppData: 'C:/Users/me/AppData/Local',
  dataDir: 'C:/Users/me/AppData/Local/SparkiiDesktop/data',
  volumes: ['C:/'],
  installDirs: ['C:/Program Files/SparkiiDesktop'],
};

function probe(): WorkspacePathProbe {
  const key = (v: string) => v.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return {
    inspect: async (target) => ({
      displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
      nearestExistingAncestor: target, isDirectory: true, isReparsePoint: false, exists: true,
    }),
    isSameOrDescendant: async (root, target) => {
      const r = key(root); const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (left, right) => key(left) === key(right),
  };
}

describe('windowsProtectedRoots', () => {
  it('tags every protected root with an explicit riskClass and category', () => {
    const roots = windowsProtectedRoots(opts);
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const exact = (path: string) => roots.find((root) => key(root.path) === key(path))!;
    const byPath = (fragment: string) => roots.find((root) => root.path.toLowerCase().includes(fragment.toLowerCase()))!;
    expect(exact('C:/Users/me')).toMatchObject({ riskClass: 'deny', policy: 'boundary' });
    expect(exact('C:/')).toMatchObject({ riskClass: 'deny', policy: 'boundary' });
    expect(byPath('Users/me')).toMatchObject({ riskClass: 'deny', policy: 'boundary' });
    expect(byPath('Windows')).toMatchObject({ riskClass: 'high-risk', policy: 'closure', highRiskCategory: 'system' });
    expect(byPath('SparkiiDesktop/data')).toMatchObject({ riskClass: 'high-risk', policy: 'closure', highRiskCategory: 'app-data' });
    expect(byPath('.ssh')).toMatchObject({ riskClass: 'high-risk', policy: 'closure', highRiskCategory: 'credentials' });
    expect(byPath('Start Menu/Programs/Startup')).toMatchObject({ riskClass: 'high-risk', highRiskCategory: 'startup' });
    expect(byPath('Program Files/SparkiiDesktop')).toMatchObject({ riskClass: 'high-risk', highRiskCategory: 'app-data' });
  });

  it('still rejects a workspace admitted inside a high-risk root', async () => {
    const roots = windowsProtectedRoots(opts);
    const result = await admitWorkspace({
      target: 'C:/Users/me/AppData/Local/SparkiiDesktop/data/project',
      protectedRoots: roots,
      probe: probe(),
    });
    expect(result).toMatchObject({ ok: false, ruleId: 'workspace.closure-root' });
  });

  it('rejects an input root inside a high-risk root', async () => {
    const { createTaskGrant } = await import('../electron/main/security/task-grant-factory.js');
    await expect(createTaskGrant({
      sessionId: 's1', agentId: 'general', profileId: 'general', actorId: 'u1',
      unattended: false, planMode: 'execute', permissionMode: 'ask',
      workspacePath: 'C:/Users/me/Documents/Sparkii/workspaces/general/p1',
      scratchParent: 'C:/Users/me/AppData/Local/SparkiiDesktop/data/tasks',
      inputRoots: ['C:/Windows/win.ini'],
      protectedRoots: windowsProtectedRoots(opts),
      probe: probe(),
    })).rejects.toThrow(/closure root/i);
  });
});
```


- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run apps/desktop/test/windows-platform.test.ts`
Expected: FAIL（`windowsProtectedRoots` 返回无 `riskClass`/`highRiskCategory`；`installDirs` 未支持）。

- [ ] **Step 3: 实现 windowsProtectedRoots 标注**

`apps/desktop/electron/main/security/windows-platform.ts` 修改 `WindowsPlatformOptions` 与 `windowsProtectedRoots`：

```ts
export interface WindowsPlatformOptions {
  home: string;
  windowsDir: string;
  programFiles: string;
  programFilesX86?: string;
  programData?: string;
  appData: string;
  localAppData: string;
  dataDir: string;
  volumes?: string[];
  credentialDirs?: string[];
  installDirs?: string[];
  readReparsePointAttribute?: (path: string) => Promise<number>;
}

export function windowsProtectedRoots(
  opts: WindowsPlatformOptions,
): ProtectedRoot[] {
  const credentials = opts.credentialDirs ?? [
    win32.join(opts.home, '.ssh'),
    win32.join(opts.home, '.aws'),
    win32.join(opts.home, '.config'),
    win32.join(opts.home, '.gnupg'),
    win32.join(opts.home, '.git-credentials'),
    win32.join(opts.home, '.gitconfig'),
  ];
  const startupDirs = [
    win32.join(opts.appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'),
    ...(opts.programData
      ? [win32.join(opts.programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'StartUp')]
      : []),
  ];
  const rawRoots: ProtectedRoot[] = [
    { path: opts.home, policy: 'boundary', riskClass: 'deny' },
    ...(opts.volumes ?? []).map((path) => ({
      path,
      policy: 'boundary' as const,
      riskClass: 'deny' as const,
    })),
    { path: opts.windowsDir, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'system' },
    { path: opts.programFiles, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
    ...(opts.programFilesX86
      ? [{ path: opts.programFilesX86, policy: 'closure' as const, riskClass: 'high-risk' as const, highRiskCategory: 'app-data' as const }]
      : []),
    ...(opts.programData
      ? [{ path: opts.programData, policy: 'closure' as const, riskClass: 'high-risk' as const, highRiskCategory: 'system' as const }]
      : []),
    { path: opts.appData, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
    { path: win32.join(opts.appData, 'SparkiiDesktop'), policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
    { path: opts.localAppData, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
    { path: opts.dataDir, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
    ...(opts.installDirs ?? []).filter(Boolean).map((path) => ({
      path, policy: 'closure' as const, riskClass: 'high-risk' as const, highRiskCategory: 'app-data' as const,
    })),
    ...startupDirs.map((path) => ({
      path, policy: 'closure' as const, riskClass: 'high-risk' as const, highRiskCategory: 'startup' as const,
    })),
    ...credentials.map((path) => ({
      path, policy: 'closure' as const, riskClass: 'high-risk' as const, highRiskCategory: 'credentials' as const,
    })),
  ];

  const seen = new Set<string>();
  return rawRoots.map((root) => ({
    ...root,
    path: normalizedWindowsPath(root.path).replace(/\\/g, '/'),
  })).filter((root) => {
    const key = windowsPathKey(root.path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
```

`apps/desktop/electron/main/runtime.ts` 中 `const options = {...}` 增加：

```ts
      installDirs: [dirname(process.execPath), process.resourcesPath].filter(Boolean),
```

（`dirname` 已在 runtime.ts 从 `node:path` 导入。）

- [ ] **Step 4: 修复旧测试中构造的 ProtectedRoot（保留 legacy 字段兼容，不强制改）并跑测试**

Run: `pnpm vitest run apps/desktop/test/windows-platform.test.ts apps/desktop/test/task-grant-factory.test.ts packages/approval/test/workspace-admission.test.ts`
Expected: PASS。

说明：`windowsProtectedRoots` 按 spec §2.2 将整个 `localAppData`/`appData` 标为 high-risk；Windows 上 `os.tmpdir()` 默认在 `%LOCALAPPDATA%\Temp`，但 Task 12 验收测试手工注入自己的 `roots`（不含真实 localAppData），因此临时测试目录不会误判为 high-risk；生产以 runtime 注入的真实 roots 为准，此点属 spec 口径而非计划偏离。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/windows-platform.ts apps/desktop/electron/main/runtime.ts apps/desktop/test/windows-platform.test.ts
git commit -m "feat(security): classify Windows protected roots into deny and high-risk"
```

---

## Task 3: ActionNormalizer 路径分类优先级（credential 优先 / hardDeny / trusted / high-risk / alias）

**Files:**
- Modify: `apps/desktop/electron/main/security/action-normalizer.ts:23-45,240-320`
- Test: `apps/desktop/test/action-normalizer.test.ts`（重写受影响断言 + 新增 P0-A7/A18/A19 分类用例）

**Interfaces:**
- Consumes: `classifyHighRiskSegment`, `resolveProtectedRootRiskClass`（Task 1）；`TrustedDirsProvider = () => string[]`。
- Produces:
  - `ActionNormalizerOptions.trustedDirs?: () => string[]`
  - `classifyPath()` 新优先级：`reparse/reserved/alias/root hard deny → body scope 标记 → trusted 匹配 → 非本体 high-risk 根 → external`；返回的 `ResourceRef` 带 `hardDenyReason`/`highRiskReason`/`trustAnchor`。
  - `.sparkii`/reparse/根/父目录/硬链接别名不再抛 `ActionNormalizationError`，而是返回 `scope:'critical'` + `hardDenyReason` 交由策略 deny（`hardlink alias` 同时 `trustAnchor:true`）。

- [ ] **Step 1: 写失败测试（替换 `apps/desktop/test/action-normalizer.test.ts` 中旧断言并新增）**

在 `normalizer()` 中注入 protectedRoots 带 `riskClass`/`highRiskCategory` 与 `trustedDirs`：

```ts
const trusted = ['C:/trusted'];
const protectedRoots = [
  { path: 'C:/Users/me', policy: 'boundary' as const, riskClass: 'deny' as const },
  { path: 'C:/Windows', policy: 'closure' as const, riskClass: 'high-risk' as const, highRiskCategory: 'system' as const },
  { path: 'C:/Users/me/AppData', policy: 'closure' as const, riskClass: 'high-risk' as const, highRiskCategory: 'app-data' as const },
  { path: 'C:/Users/me/.ssh', policy: 'closure' as const, riskClass: 'high-risk' as const, highRiskCategory: 'credentials' as const },
];
function normalizer() {
  return createActionNormalizer({
    descriptors: DEFAULT_TOOL_DESCRIPTORS,
    protectedRoots,
    probe: probe(),
    trustedDirs: () => trusted,
    now: () => 1_000,
  });
}

it('keeps credential/config high-risk even inside workspace, scratch, trusted dirs', async () => {
  const cases = [
    ['C:/ws/.env', 'workspace'],
    ['C:/ws/.git/config', 'workspace'],
    ['C:/ws/id_rsa', 'workspace'],
    ['C:/scratch/t1/.env', 'scratch'],
    ['C:/trusted/.env', 'high-risk'],
  ] as const;
  for (const [path, expectedScope] of cases) {
    const action = await normalizer().normalize(write({ path, content: 'x' }), grant);
    expect(action.resources[0]).toMatchObject({
      scope: expectedScope,
      highRiskReason: expect.any(String),
    });
    expect(action.risk).toBe('high-risk');
  }
});

it('does not flag an ordinary scratch file as high-risk', async () => {
  const action = await normalizer().normalize(write({ path: 'C:/scratch/t1/a.txt', content: 'x' }), grant);
  expect(action.resources[0]).toMatchObject({ scope: 'scratch' });
  expect(action.resources[0].highRiskReason).toBeUndefined();
  expect(action.risk).toBe('write');
});

it('classifies protected roots, trusted dirs and external paths', async () => {
  const windows = await normalizer().normalize(write({ path: 'C:/Windows/win.ini', content: 'x' }), grant);
  expect(windows.resources[0]).toMatchObject({ scope: 'high-risk', highRiskReason: 'system' });
  const data = await normalizer().normalize(write({ path: 'C:/Users/me/AppData/Local/SparkiiDesktop/data/settings.json', content: 'x' }), grant);
  expect(data.resources[0]).toMatchObject({ scope: 'high-risk', highRiskReason: 'app-data' });
  const trusted = await normalizer().normalize(write({ path: 'C:/trusted/a.txt', content: 'x' }), grant);
  expect(trusted.resources[0]).toMatchObject({ scope: 'trusted' });
  expect(trusted.resources[0].highRiskReason).toBeUndefined();
  const external = await normalizer().normalize(write({ path: 'D:/other/a.txt', content: 'x' }), grant);
  expect(external.resources[0]).toMatchObject({ scope: 'external' });
});

it('turns .sparkii, reparse, workspace root and hard-link alias into hard denies', async () => {
  const reserved = await normalizer().normalize(write({ path: 'C:/ws/.sparkii/memory.txt', content: 'x' }), grant);
  expect(reserved.resources[0]).toMatchObject({ scope: 'critical', hardDenyReason: 'reserved' });
  const root = await normalizer().normalize(write({ path: 'C:/ws', content: 'x' }), grant);
  expect(root.resources[0]).toMatchObject({ scope: 'critical', hardDenyReason: 'root' });
  const aliasProbe = {
    ...probe(),
    inspect: async (target: string) => ({
      ...(await probe().inspect(target)),
      exists: true,
      isDirectory: false,
      linkCount: 2,
    }),
  };
  const aliasNormalizer = createActionNormalizer({
    descriptors: DEFAULT_TOOL_DESCRIPTORS,
    protectedRoots,
    probe: aliasProbe,
  });
  const alias = await aliasNormalizer.normalize(write({ path: 'C:/trusted/a.txt', content: 'x' }), grant);
  expect(alias.resources[0]).toMatchObject({
    scope: 'critical',
    hardDenyReason: 'alias',
    trustAnchor: true,
  });
});
```

同时把旧测试中 `marks out-of-workspace and scratch scopes...` 对 `trustAnchor` 的断言改为 `highRiskReason`/`hardDenyReason`；旧的 reparse/trust anchor 抛 `ActionNormalizationError` 用例改为断言 `hardDenyReason:'reparse'` / `highRiskReason:'credentials'`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run apps/desktop/test/action-normalizer.test.ts`
Expected: FAIL（新字段/优先级/trusted scope 未实现）。

- [ ] **Step 3: 实现 `classifyPath` 与 risk 派生**

在 `action-normalizer.ts` 顶部导入 `classifyHighRiskSegment`、`resolveProtectedRootRiskClass`、`type HardDenyReason`、`type HighRiskReason`。修改 `ActionNormalizerOptions`：

```ts
export interface ActionNormalizerOptions {
  descriptors: NormalizedToolDescriptor[];
  protectedRoots: ProtectedRoot[];
  probe: WorkspacePathProbe;
  /** Main-only provider; returns canonical trusted directories (case-insensitive compare via probe). */
  trustedDirs?: () => string[];
  now?: () => number;
}
```

替换 `classifyPath` 为：

```ts
function isRootPath(canonical: string): boolean {
  return /^[a-z]:\/?$/i.test(canonical) || canonical === '/' || canonical === '\\';
}

async function classifyPath(
  rawTarget: string,
  grant: TaskGrant,
  options: ActionNormalizerOptions,
): Promise<ResourceRef> {
  const absolute = isAbsolutePath(rawTarget)
    ? rawTarget
    : resolvePath(grant.workspaceRoot, rawTarget);
  let inspected;
  try {
    inspected = await options.probe.inspect(absolute);
  } catch (error) {
    throw new ActionNormalizationError(
      'PROBE_FAILED',
      error instanceof Error ? error.message : String(error),
    );
  }
  const canonical = inspected.canonicalPath;
  const parent = await options.probe.inspect(dirnamePath(canonical));

  // 1. 段名级凭据/配置模式：先于一切 scope，稍后保留 highRiskReason 不被 scope 洗掉。
  const segmentHighRisk = classifyHighRiskSegment(canonical);

  // 2. 硬拒绝：reparse → .sparkii → 硬链接别名 → 根/工作区根与父目录。
  let hardDenyReason: HardDenyReason | undefined;
  let alias = false;
  if (inspected.isReparsePoint || parent.isReparsePoint) {
    hardDenyReason = 'reparse';
  } else if (isPlatformReservedPath(canonical)) {
    hardDenyReason = 'reserved';
  } else if (
    inspected.exists === true
    && inspected.isDirectory === false
    && (inspected.linkCount ?? 0) > 1
  ) {
    hardDenyReason = 'alias';
    alias = true;
  } else if (isRootPath(canonical) || isSameOrParent(canonical, grant.workspaceRoot)) {
    hardDenyReason = 'root';
  } else {
    for (const root of options.protectedRoots) {
      if (
        resolveProtectedRootRiskClass(root) === 'deny'
        && await options.probe.isSameObject(root.path, canonical)
      ) {
        hardDenyReason = 'root';
        break;
      }
    }
  }
  if (hardDenyReason) {
    return {
      kind: 'path',
      value: canonical,
      identity: inspected.identity,
      parentIdentity: parent.identity,
      scope: 'critical',
      hardDenyReason,
      ...(alias ? { trustAnchor: true } : {}),
    };
  }

  // 3. TaskGrant 本体资源标记 scope。
  let scope: ResourceRef['scope'] = 'external';
  if (await options.probe.isSameOrDescendant(grant.workspaceRoot, canonical)) {
    scope = 'workspace';
  } else if (await options.probe.isSameOrDescendant(grant.scratchRoot, canonical)) {
    scope = 'scratch';
  } else {
    for (const input of grant.inputRoots) {
      if (await options.probe.isSameOrDescendant(input.path, canonical)) {
        scope = 'input';
        break;
      }
    }
  }

  // 4. 非本体资源：先判信任目录（仅作为 scope 标记，不能豁免高危）。
  if (scope === 'external' && options.trustedDirs) {
    for (const dir of options.trustedDirs()) {
      if (await options.probe.isSameOrDescendant(dir, canonical)) {
        scope = 'trusted';
        break;
      }
    }
  }

  // 5. 高危：段名模式优先；非本体资源再判高危根（scratch 位于 <dataDir> 内，仅豁免根高危）；
  //    信任目录内命中高危根时 scope 直接标 high-risk（不给 trusted allow）。
  let highRiskReason: HighRiskReason | undefined = segmentHighRisk;
  if (
    !highRiskReason
    && scope !== 'workspace'
    && scope !== 'input'
    && scope !== 'scratch'
  ) {
    for (const root of options.protectedRoots) {
      if (resolveProtectedRootRiskClass(root) !== 'high-risk') continue;
      if (await options.probe.isSameOrDescendant(root.path, canonical)) {
        highRiskReason = root.highRiskCategory ?? 'app-data';
        break;
      }
    }
  }
  if (highRiskReason && (scope === 'trusted' || scope === 'external')) {
    scope = 'high-risk';
  }

  return {
    kind: 'path',
    value: canonical,
    identity: inspected.identity,
    parentIdentity: parent.identity,
    scope,
    ...(highRiskReason ? { highRiskReason } : {}),
  };
}
```

在 `normalize()` 生成 action 时，按资源派生 `risk`（`shellSafety`/`shellMeta` 在 Task 4 引入）：

```ts
      const baseRisk = typeof descriptor.risk === 'function'
        ? descriptor.risk(args)
        : descriptor.risk;
      const derivedRisk: SecurityRisk = resources.some(
        (resource) => resource.highRiskReason !== undefined
          || resource.scope === 'high-risk',
      ) ? 'high-risk' : baseRisk;
      return {
        id: randomUUID(),
        subjectId: grant.actorId,
        taskId: grant.taskId,
        sessionId: grant.sessionId,
        agentId: grant.agentId,
        profileId: grant.profileId,
        toolName: descriptor.toolName,
        capability: descriptor.capability,
        approvalClass,
        resources,
        payload: freezePayload(args),
        payloadHash: hashPayload(args),
        risk: derivedRisk,
        reason: descriptor.reason,
        ...(descriptor.externalEffect ? { externalEffect: descriptor.externalEffect } : {}),
        ...(hardDenyRule ? { hardDenyRule } : {}),
      };
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run apps/desktop/test/action-normalizer.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/action-normalizer.ts apps/desktop/test/action-normalizer.test.ts
git commit -m "feat(security): classify paths by credential-first high-risk and hard-deny priorities"
```

---

## Task 4: shell 命令安全白名单 + normalizer shell 集成与审计元数据

**Files:**
- Create: `apps/desktop/electron/main/security/shell-command-safety.ts`
- Modify: `apps/desktop/electron/main/security/action-normalizer.ts`（移除旧 `classifyShellCommand`，改用新模块并挂 `shellSafety`/`shellMeta`）
- Test: `apps/desktop/test/shell-command-safety.test.ts`
- Test: `apps/desktop/test/action-normalizer.test.ts`（bash 用例更新）

**Interfaces:**
- Consumes: `ShellSafetyTier`, `ShellSafetyInfo`, `ShellAuditMeta`（Task 1）；`WorkspacePathProbe`。
- Produces:
  - `interface ShellCommandClassification { tier: ShellSafetyTier; approvalClass: ActionApprovalClass; risk: SecurityRisk; hardDenyRule?: string; reason: string; sessionEligible: boolean; commandSha256: string; commandLength: number }`
  - `async function classifyShellCommand(command: string, opts: { cwd: string; probe: WorkspacePathProbe; inspectPath: (absolutePath: string) => Promise<{ safeRead: boolean; highRisk: boolean; hardDeny: boolean }> }): Promise<ShellCommandClassification>`
  - `function shellAuditCwdKey(workspaceRoot: string): string`
  - 任何 `git` 命令输出 `sessionEligible:false`；`tier`：`allow`（白名单）/`ask`（默认，可 session 记忆除非 git）/`high-risk`/`deny`。

- [ ] **Step 1: 写失败测试 `apps/desktop/test/shell-command-safety.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import type { WorkspacePathProbe } from '@sparkii/approval';
import { classifyShellCommand } from '../electron/main/security/shell-command-safety.js';

const probe: WorkspacePathProbe = {
  inspect: async (target) => ({
    displayPath: target,
    canonicalPath: target,
    identity: `object:${target.toLowerCase()}`,
    nearestExistingAncestor: target,
    isDirectory: false,
    isReparsePoint: false,
    exists: true,
  }),
  isSameOrDescendant: async (root, target) => {
    const r = root.toLowerCase(); const t = target.toLowerCase();
    return t === r || t.startsWith(`${r}/`);
  },
  isSameObject: async (a, b) => a.toLowerCase() === b.toLowerCase(),
};

const opts = {
  cwd: 'C:/ws',
  probe,
  inspectPath: async (absolute: string) => {
    const low = absolute.toLowerCase();
    if (low.includes('.ssh') || low.includes('/.env')) return { safeRead: true, highRisk: true, hardDeny: false };
    if (low.startsWith('c:/ws/') || low.startsWith('c:/trusted/')) return { safeRead: true, highRisk: false, hardDeny: false };
    return { safeRead: false, highRisk: false, hardDeny: false };
  },
};

describe('classifyShellCommand allow list', () => {
  it.each([
    'pwd',
    'ls',
    'ls -l',
    'ls -la',
    'ls -al',
    'ls -h',
    'ls -lah src',
    'cat README.md',
    'head -n 5 a.txt',
    'tail -n 10 a.txt',
    'wc -l a.txt',
    'wc -w a.txt',
    'grep -n export src/a.ts',
    'grep -i -F needle src/a.ts',
    'rg -n needle src',
    'find . -name "*.ts" -type f',
    'find src -name "*.md" -type d',
    'node --version',
    'npm --version',
    'pnpm --version',
    'python --version',
    'type node',
    'where node',
    'dir src',
    'cat C:/trusted/a.txt',
  ])('allows safe read-only command: %s', async (command) => {
    const result = await classifyShellCommand(command, opts);
    expect(result.tier).toBe('allow');
    expect(result.sessionEligible).toBe(false);
  });

  it('keeps recursive force delete as high-risk and catastrophic delete as hard deny', async () => {
    expect(await classifyShellCommand('rm -rf src', opts)).toMatchObject({ tier: 'high-risk', risk: 'high-risk' });
    const catastrophic = ['rm', '-rf', '/'].join(' ');
    expect(await classifyShellCommand(catastrophic, opts)).toMatchObject({
      tier: 'deny',
      hardDenyRule: 'platform.catastrophic-target',
    });
    expect(await classifyShellCommand('git push origin main', opts)).toMatchObject({ tier: 'high-risk' });
  });

  it('classifies all git commands as at least ask and never session-eligible', async () => {
    for (const command of [
      'git status --porcelain=v1',
      'git log --oneline -n 5',
      'git log --output=x.txt',
      'git diff --ext-diff',
      'git -c core.pager=x log',
    ]) {
      const result = await classifyShellCommand(command, opts);
      expect(result.tier).toBe('ask');
      expect(result.sessionEligible).toBe(false);
    }
  });

  it.each([
    'ls --color',
    'ls | cat',
    'echo hi',
    'find . -exec rm {} ;',
    'grep -f C:/Users/me/.ssh/id_rsa src/a.ts',
    'rg --files',
    'cat /etc/passwd',
    'cat ../outside.txt',
    'rm -rf src && ls',
  ])('never allows dangerous or unknown shape: %s', async (command) => {
    const result = await classifyShellCommand(command, opts);
    expect(result.tier).not.toBe('allow');
  });

  it('marks whitelisted command reading a high-risk path as high-risk', async () => {
    expect(await classifyShellCommand('cat C:/Users/me/.ssh/id_rsa', opts)).toMatchObject({
      tier: 'high-risk',
    });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run apps/desktop/test/shell-command-safety.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `shell-command-safety.ts`**

```ts
import { createHash } from 'node:crypto';
import type {
  ActionApprovalClass,
  SecurityRisk,
  ShellSafetyTier,
  WorkspacePathProbe,
} from '@sparkii/approval';
import { isAbsolutePath, pathKeyOf, resolvePath } from '@sparkii/approval';

export interface ShellCommandClassification {
  tier: ShellSafetyTier;
  approvalClass: ActionApprovalClass;
  risk: SecurityRisk;
  hardDenyRule?: string;
  reason: string;
  sessionEligible: boolean;
  commandSha256: string;
  commandLength: number;
}

export interface ShellClassificationOptions {
  cwd: string;
  probe: WorkspacePathProbe;
  inspectPath(absolutePath: string): Promise<{ safeRead: boolean; highRisk: boolean; hardDeny: boolean }>;
}

const SHELL_METACHAR = /[|&;><`$()\r\n]/;
const HIGH_RISK_PROCESS =
  /\brm\s+-rf\b|\bgit\s+reset\s+--hard\b|\bdrop\s+(table|database)\b|\bmkfs\b|\bformat\s+/i;
const RECURSIVE_FORCE_RM =
  /(^|[\s;|&])rm\s+(?:-[^\s|]*\s+)*-{1,2}[A-Za-z]*(?:[rR][A-Za-z]*[fF]|[fF][A-Za-z]*[rR])[A-Za-z]*(\s|$)/;
const DISK_DESTRUCTION =
  /(^|[\s;|&])mkfs(?:\.\w+)?(\s|$)|(^|[\s;|&])format\s+[A-Za-z]:(\s|$)|(^|[\s;|&])dd\s[^\n|;&]*\bof=\/dev\//i;
const GIT_COMMAND = /(^|[\s;|&])git(\s|$)/i;
const GIT_REMOTE_WRITE = /(^|[\s;|&])git\b[^\n]*\bpush\b/;
const HIGH_RISK_COMMAND =
  /\b(reg\s+add\b[^\n]*CurrentVersion[\\/]+Run|schtasks\s+\/create\b|sc\s+create\b|cmdkey\b|vaultcmd\b)|id_rsa|id_ed25519|\.ssh[\\/]|\.aws[\\/]|\.gnupg[\\/]/i;
const ROOT_ARGUMENT = /(?:^|[\s"'`])(?:\/\*?|~\/|~|\$\{?HOME\}?|%USERPROFILE%|[A-Za-z]:[\\/]{0,2})(?=$|[\s"'`;&|])/;

function tokenize(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const char of command.trim()) {
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (/\s/.test(char)) {
      if (current) { tokens.push(current); current = ''; }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

const SAFE_FLAGS: Record<string, RegExp> = {
  ls: /^-[lah]+$/,
  wc: /^-[lwc]+$/,
  head: /^-n$/,
  tail: /^-n$/,
  grep: /^-[niFE]+$/,
  rg: /^-[niF]+$/,
};

function isSafeShape(tokens: string[]): { safe: boolean; paths: string[]; reason?: string } {
  const [cmd, ...rest] = tokens;
  if (!cmd) return { safe: false, paths: [], reason: '空命令' };
  if (cmd === 'pwd') {
    return rest.length === 0 ? { safe: true, paths: [] } : { safe: false, paths: [], reason: 'pwd 不接受参数' };
  }
  if (cmd === 'ls' || cmd === 'dir') {
    const paths: string[] = [];
    for (const token of rest) {
      if (token.startsWith('-')) {
        if (cmd === 'dir' || !SAFE_FLAGS.ls.test(token)) {
          return { safe: false, paths: [], reason: `不允许的 ls flag: ${token}` };
        }
      } else paths.push(token);
    }
    return { safe: true, paths };
  }
  if (cmd === 'cat') {
    if (rest.length === 0 || rest.some((t) => t.startsWith('-'))) {
      return { safe: false, paths: [], reason: 'cat 仅接受文件路径' };
    }
    return { safe: true, paths: rest };
  }
  if (cmd === 'head' || cmd === 'tail') {
    if (rest.length < 3 || rest[0] !== '-n' || !/^\d+$/.test(rest[1])) {
      return { safe: false, paths: [], reason: `${cmd} 仅允许 -n <N> <file>` };
    }
    const files = rest.slice(2);
    if (files.some((t) => t.startsWith('-'))) {
      return { safe: false, paths: [], reason: `${cmd} 仅允许 -n <N> <file>` };
    }
    return { safe: true, paths: files };
  }
  if (cmd === 'wc') {
    const flags = rest.filter((t) => t.startsWith('-'));
    const paths = rest.filter((t) => !t.startsWith('-'));
    if (flags.length !== 1 || !SAFE_FLAGS.wc.test(flags[0]) || paths.length === 0) {
      return { safe: false, paths: [], reason: 'wc 仅允许 -l|-w|-c <file>' };
    }
    return { safe: true, paths };
  }
  if (cmd === 'grep') {
    const operands: string[] = [];
    for (const token of rest) {
      if (token.startsWith('-')) {
        if (!SAFE_FLAGS.grep.test(token)) {
          return { safe: false, paths: [], reason: `不允许的 grep flag: ${token}` };
        }
      } else operands.push(token);
    }
    if (operands.length < 2) return { safe: false, paths: [], reason: 'grep 需要 pattern 与 file' };
    return { safe: true, paths: operands.slice(1) };
  }
  if (cmd === 'rg') {
    const operands: string[] = [];
    for (const token of rest) {
      if (token.startsWith('-')) {
        if (!SAFE_FLAGS.rg.test(token)) {
          return { safe: false, paths: [], reason: `不允许的 rg flag: ${token}` };
        }
      } else operands.push(token);
    }
    if (operands.length < 2) return { safe: false, paths: [], reason: 'rg 需要 pattern 与 path' };
    return { safe: true, paths: operands.slice(1) };
  }
  if (cmd === 'find') {
    const dir = rest[0];
    if (!dir || dir.startsWith('-')) {
      return { safe: false, paths: [], reason: 'find 需以目录开头' };
    }
    const tail = rest.slice(1);
    if (tail.length !== 4 || tail[0] !== '-name' || tail[2] !== '-type' || !['f', 'd'].includes(tail[3])) {
      return { safe: false, paths: [], reason: 'find 仅允许 <dir> -name <pattern> -type f|d' };
    }
    return { safe: true, paths: [dir] };
  }
  if (
    (cmd === 'node' || cmd === 'npm' || cmd === 'pnpm' || cmd === 'python')
    && rest.length === 1 && rest[0] === '--version'
  ) {
    return { safe: true, paths: [] };
  }
  if ((cmd === 'type' || cmd === 'where') && rest.length === 1 && !rest[0].startsWith('-')) {
    // `type node` / `where node` 的参数是命令名，不是文件路径，不做工作区路径校验。
    return { safe: true, paths: [] };
  }
  return { safe: false, paths: [], reason: `命令不在安全白名单: ${cmd}` };
}

export async function classifyShellCommand(
  command: string,
  opts: ShellClassificationOptions,
): Promise<ShellCommandClassification> {
  const commandSha256 = createHash('sha256').update(command, 'utf8').digest('hex');
  const commandLength = Buffer.byteLength(command, 'utf8');
  const base = { commandSha256, commandLength };
  const deny = (reason: string): ShellCommandClassification => ({
    ...base, tier: 'deny', approvalClass: 'shell', risk: 'high-risk',
    hardDenyRule: 'platform.catastrophic-target', reason, sessionEligible: false,
  });
  const highRisk = (reason: string): ShellCommandClassification => ({
    ...base, tier: 'high-risk', approvalClass: 'human_required', risk: 'high-risk',
    reason, sessionEligible: false,
  });
  const ask = (reason: string, sessionEligible: boolean): ShellCommandClassification => ({
    ...base, tier: 'ask', approvalClass: 'shell', risk: 'write', reason, sessionEligible,
  });
  const allow = (reason: string): ShellCommandClassification => ({
    ...base, tier: 'allow', approvalClass: 'shell', risk: 'read', reason, sessionEligible: false,
  });

  if (
    DISK_DESTRUCTION.test(command)
    || (RECURSIVE_FORCE_RM.test(command) && ROOT_ARGUMENT.test(command))
  ) {
    return deny('灾难性磁盘或根目录破坏命令');
  }
  if (GIT_REMOTE_WRITE.test(command)) return highRisk('Git 远端写操作需要高危确认');
  if (HIGH_RISK_PROCESS.test(command) || HIGH_RISK_COMMAND.test(command)) {
    return highRisk('高危命令或访问凭据/启动项');
  }
  if (SHELL_METACHAR.test(command)) {
    return ask('包含管道/重定向/复合命令', !GIT_COMMAND.test(command));
  }
  const tokens = tokenize(command);
  if (tokens[0]?.toLowerCase() === 'git' || GIT_COMMAND.test(command)) {
    return ask('P0 不自动放行任何 git 命令', false);
  }
  const shape = isSafeShape(tokens);
  if (!shape.safe) return ask(shape.reason ?? '不在安全白名单', true);

  for (const rawPath of shape.paths) {
    const absolute = isAbsolutePath(rawPath)
      ? rawPath
      : resolvePath(opts.cwd, rawPath);
    const inspected = await opts.probe.inspect(absolute);
    if (inspected.isReparsePoint) return highRisk('安全命令访问了 reparse 路径');
    const verdict = await opts.inspectPath(inspected.canonicalPath);
    if (verdict.hardDeny) return deny('安全命令访问硬拒绝目标');
    if (verdict.highRisk) return highRisk('安全命令访问高危/凭据目标');
    if (!verdict.safeRead) return ask('安全命令的路径参数不在工作区或信任目录', true);
  }
  return allow('安全只读命令白名单');
}

export function shellAuditCwdKey(workspaceRoot: string): string {
  return pathKeyOf(workspaceRoot);
}
```

在 `action-normalizer.ts` 的 `normalize()` 中替换旧 shell 分支：

```ts
      let shellSafety: ShellSafetyInfo | undefined;
      let shellMeta: ShellAuditMeta | undefined;
      let riskOverride: SecurityRisk | undefined;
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
        shellSafety = {
          tier: classification.tier,
          reason: classification.reason,
          sessionEligible: classification.sessionEligible,
        };
        shellMeta = {
          commandSha256: classification.commandSha256,
          commandLength: classification.commandLength,
          cwdKey: shellAuditCwdKey(grant.workspaceRoot),
        };
        resources.push({
          kind: 'process',
          value: descriptor.processName ?? descriptor.toolName,
          identity: `${descriptor.processName ?? descriptor.toolName}:host`,
          scope: 'workspace',
        });
      }
```

返回对象中写入 `risk: riskOverride ?? derivedRisk` 以及 `...(shellSafety ? { shellSafety } : {})`、`...(shellMeta ? { shellMeta } : {})`。把 bash 描述符的 `risk` 改为固定 `'write'`，删除旧 sync `classifyShellCommand` 与相关正则。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run apps/desktop/test/shell-command-safety.test.ts apps/desktop/test/action-normalizer.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/shell-command-safety.ts apps/desktop/electron/main/security/action-normalizer.ts apps/desktop/test/shell-command-safety.test.ts apps/desktop/test/action-normalizer.test.ts
git commit -m "feat(security): add enumerated safe shell command whitelist"
```

---

## Task 5: Policy 唯一决策引擎重写（hardDeny → highRisk → body resources → platform rules → requireApproval）

**Files:**
- Modify: `packages/approval/src/security/policy.ts:1-235`
- Test: `packages/approval/test/security-policy.test.ts`（重写/扩充）
- Delete: `packages/approval/test/workspace-boundary.test.ts`（`workspaceBoundary: strict` 退役，语义并入 security-policy 用例）

**Interfaces:**
- Consumes: `PolicyOutcome` 新字段（Task 1）；`ResourceRef.highRiskReason/hardDenyReason/trustAnchor/scope`；`SecurityAction.shellSafety`。
- Produces: `evaluatePolicy(input: PolicyInput): PolicyOutcome` 固定顺序：
  1. 身份/过期 → deny。
  2. `scope==='critical'`/`hardDenyReason`/`trustAnchor` → deny（alias 用 `platform.trust-anchor`，其余 `platform.critical-target`）；`action.hardDenyRule` → deny；`planMode` 非 read → deny；`!platformReady` → deny。
  3. 任一资源 `highRiskReason`（含 workspace/scratch/trusted 内凭据）或 `scope==='high-risk'`，或非路径 `risk==='high-risk'`，或 shell `tier==='high-risk'` → `ask` + `ruleId:'platform.high-risk-confirm'` + `risk:'high-risk'` + `memoryEligible:null`。
  4. 多路径 `fs.read`（所有资源均为 path）：全部在 workspace/input/scratch → allow `workspace.read`；全部 trusted → allow `trusted.read`；任一 external 且其余均为 workspace/input/scratch/trusted/external → allow `workspace.read-outside`。
  5. 多路径 `fs.write`（按资源逐项判定，不要求所有资源同 scope）：任一 input → deny `workspace.input-readonly`；否任一 external → ask `platform.external-write`（`memoryEligible:null`，覆盖 workspace→external、trusted→external 的 move）；全部在 workspace/scratch/trusted → allow（有 trusted 时 `trusted.crud`，否则 `workspace.crud`；覆盖 workspace→trusted 的 move）。
  6. 其余 fs 路径 scope（如 plugin）不落入上述规则 → 继续进入非路径/能力规则。
  7. process.exec：`shellSafety.tier` allow → allow `shell.safe-command`；ask → ask `platform.base-ask`（`memoryEligible` 取 `session-shell` 除非 `sessionEligible:false`）；deny 返回 `platform.catastrophic-target`。
  8. `approvalClass==='human_required'` 非路径 → ask `platform.human-required`（非路径资源给 `memoryEligible:'session-tool'`）。
  9. 绑定的 `net.connect`/`connector.invoke`/`task.delegate` → allow `task-grant`；其余 → deny `platform.capability-not-granted`。
  10. `requireApproval` 仅在基础结论为 `allow` 时升级为 ask `profile.require-approval` + `memoryEligible:null`。

- [ ] **Step 1: 写失败测试（改写 `security-policy.test.ts` 关键断言）**

```ts
const externalWrite = (patch: Partial<SecurityAction> = {}): SecurityAction => ({
  ...workspaceWrite,
  resources: [{ kind: 'path', value: 'C:/outside/a.txt', identity: 'file:2', scope: 'external' }],
  ...patch,
});
const externalRead: SecurityAction = {
  ...workspaceWrite, toolName: 'read', capability: 'fs.read', risk: 'read',
  resources: [{ kind: 'path', value: 'C:/outside/a.txt', identity: 'file:2', scope: 'external' }],
};
const highRiskWrite: SecurityAction = {
  ...workspaceWrite,
  risk: 'high-risk',
  resources: [{ kind: 'path', value: 'C:/ws/.env', identity: 'file:env', scope: 'workspace', highRiskReason: 'credentials' }],
};
const trustedWrite: SecurityAction = {
  ...workspaceWrite,
  resources: [{ kind: 'path', value: 'C:/trusted/a.txt', identity: 'file:t', scope: 'trusted' }],
};

it('allows external reads with no ask, asks once for external writes and never denies them', () => {
  expect(evaluate({ action: externalRead })).toMatchObject({ decision: 'allow', ruleId: 'workspace.read-outside' });
  expect(evaluate({ action: externalWrite() })).toMatchObject({
    decision: 'ask', ruleId: 'platform.external-write', memoryEligible: null,
  });
});

it('asks high-risk confirm for credential/config targets inside workspace and skips every memory exemption', () => {
  expect(evaluate({ action: highRiskWrite })).toMatchObject({
    decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null,
  });
  expect(evaluate({ action: { ...highRiskWrite, resources: [{ ...highRiskWrite.resources[0], scope: 'trusted' }] } }))
    .toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
});

it('allows trusted dir CRUD and keeps plan mode read-only before allow', () => {
  expect(evaluate({ action: trustedWrite })).toMatchObject({ decision: 'allow', ruleId: 'trusted.crud' });
  expect(evaluate({ action: trustedWrite, grant: { ...grant, planMode: 'plan' } }))
    .toMatchObject({ decision: 'deny', ruleId: 'plan-mode.read-only' });
  expect(evaluate({ action: externalWrite(), grant: { ...grant, planMode: 'plan' } }))
    .toMatchObject({ decision: 'deny', ruleId: 'plan-mode.read-only' });
});

it('allows safe shell, asks ordinary shell with session-shell memory and asks high-risk shell strongly', () => {
  expect(evaluate({ action: shellAction({ shellSafety: { tier: 'allow', reason: 'safe', sessionEligible: false } }) }))
    .toMatchObject({ decision: 'allow', ruleId: 'shell.safe-command' });
  expect(evaluate({ action: shellAction({ shellSafety: { tier: 'ask', reason: 'normal', sessionEligible: true } }) }))
    .toMatchObject({ decision: 'ask', ruleId: 'platform.base-ask', memoryEligible: 'session-shell' });
  expect(evaluate({ action: shellAction({ risk: 'high-risk', shellSafety: { tier: 'high-risk', reason: 'git', sessionEligible: false } }) }))
    .toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null });
  expect(evaluate({ action: shellAction({ shellSafety: { tier: 'ask', reason: 'git', sessionEligible: false } }) }))
    .toMatchObject({ decision: 'ask', memoryEligible: null });
});

it('hard-denies alias trust anchors and critical targets even in trusted scopes', () => {
  expect(evaluate({ action: { ...workspaceWrite, resources: [{ ...workspaceWrite.resources[0], scope: 'critical', hardDenyReason: 'alias', trustAnchor: true }] } }))
    .toMatchObject({ decision: 'deny', ruleId: 'platform.trust-anchor' });
  expect(evaluate({ action: { ...workspaceWrite, resources: [{ ...workspaceWrite.resources[0], scope: 'critical', hardDenyReason: 'reserved' }] } }))
    .toMatchObject({ decision: 'deny', ruleId: 'platform.critical-target' });
});

it('applies requireApproval only on top of a base allow and never on already-ask/high-risk', () => {
  expect(evaluate({ action: workspaceWrite, profilePolicy: { ...profilePolicy, requireApproval: ['fs.write'] } }))
    .toMatchObject({ decision: 'ask', ruleId: 'profile.require-approval', memoryEligible: null });
  expect(evaluate({ action: externalWrite(), profilePolicy: { ...profilePolicy, requireApproval: ['fs.write'] } }))
    .toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
  expect(evaluate({ action: highRiskWrite, profilePolicy: { ...profilePolicy, requireApproval: ['fs.write'] } }))
    .toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
});

it('denies input writes and unbound capabilities', () => {
  expect(evaluate({ action: { ...workspaceWrite, resources: [{ ...workspaceWrite.resources[0], scope: 'input' }] } }))
    .toMatchObject({ decision: 'deny', ruleId: 'workspace.input-readonly' });
  expect(evaluate({ action: { ...workspaceWrite, capability: 'connector.invoke', approvalClass: 'auto', resources: [] } }))
    .toMatchObject({ decision: 'deny', ruleId: 'platform.capability-not-granted' });
});

it('evaluates mixed-scope move resources per resource (workspace→external, workspace→trusted, trusted→external)', () => {
  const ws = { kind: 'path' as const, value: 'C:/ws/a.txt', identity: 'f:ws', scope: 'workspace' as const };
  const trusted = { kind: 'path' as const, value: 'C:/trusted/a.txt', identity: 'f:t', scope: 'trusted' as const };
  const external = { kind: 'path' as const, value: 'C:/outside/a.txt', identity: 'f:o', scope: 'external' as const };
  const move = (resources: typeof ws[]) => evaluate({
    action: { ...workspaceWrite, toolName: 'move', resources },
  });
  expect(move([ws, external])).toMatchObject({ decision: 'ask', ruleId: 'platform.external-write', memoryEligible: null });
  expect(move([trusted, external])).toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
  expect(move([ws, trusted])).toMatchObject({ decision: 'allow', ruleId: 'trusted.crud' });
  expect(move([ws, { ...ws, scope: 'input' }])).toMatchObject({ decision: 'deny', ruleId: 'workspace.input-readonly' });
});

it('allows mixed-scope path reads as long as no write/input/high-risk rule blocks them', () => {
  const readMove = evaluate({
    action: {
      ...workspaceWrite,
      toolName: 'read',
      capability: 'fs.read',
      risk: 'read',
      resources: [
        { kind: 'path', value: 'C:/ws/a.txt', identity: 'f:ws', scope: 'workspace' },
        { kind: 'path', value: 'C:/outside/b.txt', identity: 'f:out', scope: 'external' },
      ],
    },
  });
  expect(readMove).toMatchObject({ decision: 'allow', ruleId: 'workspace.read-outside' });
});

it('reports the shell reason and risk for high-risk shell commands even with legacy highRiskDoubleConfirm:false', () => {
  const out = evaluate({
    action: shellAction({
      risk: 'high-risk',
      shellSafety: { tier: 'high-risk', reason: 'Git 远端写操作需要高危确认', sessionEligible: false },
    }),
    profilePolicy: { requireApproval: [], timeoutMs: 300_000, highRiskDoubleConfirm: false },
  });
  expect(out).toMatchObject({
    decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null,
  });
  expect(out.reason).toBe('Git 远端写操作需要高危确认');
});
```

`profilePolicy` 测试夹具更新为 `{ defaultPermissionMode: 'ask', allowedPermissionModes: ['ask'], requireApproval: [], timeoutMs: 300_000 }`（Task 16 精简 `PlatformProfilePolicy` 后再删掉 `defaultPermissionMode`/`allowedPermissionModes`；Phase B 期间保持现有必填字段以通过 typecheck）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/approval/test/security-policy.test.ts`
Expected: FAIL（旧 policy 对 external write 返回 deny；无 high-risk/trusted/shellSafety 规则）。

- [ ] **Step 3: 重写 `policy.ts`**

```ts
import type {
  PolicyInput,
  PolicyOutcome,
  SecurityAction,
  TaskGrant,
} from './types.js';

function matchesPolicyEntry(
  entries: string[] | undefined,
  action: SecurityAction,
): boolean {
  return entries?.some((entry) =>
    entry === action.capability || entry === action.toolName,
  ) ?? false;
}

export const WORKSPACE_WRITE_OUTSIDE_REASON =
  '本会话只能修改工作区内的文件：把要改的文件导入项目资料区后再修改。';

function boundNonPathGrant(
  grant: TaskGrant,
  action: SecurityAction,
): PolicyOutcome | null {
  if (action.resources.length === 0) return null;
  const bound = action.resources.every((resource) => {
    if (action.capability === 'net.connect') {
      return resource.kind === 'domain'
        && resource.scope === 'external'
        && grant.networkDomains.includes(resource.value);
    }
    if (action.capability === 'connector.invoke') {
      return resource.kind === 'connector'
        && resource.scope === 'external'
        && grant.externalCapabilities.includes(resource.value);
    }
    if (action.capability === 'task.delegate') {
      return resource.kind === 'task'
        && resource.value === grant.taskId
        && resource.scope === 'workspace';
    }
    return false;
  });
  if (!bound) return null;
  return {
    decision: 'allow',
    ruleId: 'task-grant',
    reason: '目标属于当前任务的既有能力授权',
  };
}

function evaluateBase(action: SecurityAction, grant: TaskGrant): PolicyOutcome {
  const pathResources = action.resources.filter((resource) => resource.kind === 'path');
  const allPaths = action.resources.length > 0 && pathResources.length === action.resources.length;

  if (action.capability === 'fs.read' && allPaths
    && pathResources.every((r) => ['workspace', 'input', 'scratch'].includes(r.scope))) {
    return { decision: 'allow', ruleId: 'workspace.read', reason: '目标属于当前任务的只读范围' };
  }
  if (action.capability === 'fs.read' && allPaths
    && pathResources.every((r) => r.scope === 'trusted')) {
    return { decision: 'allow', ruleId: 'trusted.read', reason: '信任目录内读取无需审批' };
  }
  if (action.capability === 'fs.read' && allPaths
    && pathResources.some((r) => r.scope === 'external')
    && pathResources.every((r) => ['workspace', 'input', 'scratch', 'trusted', 'external'].includes(r.scope))) {
    return { decision: 'allow', ruleId: 'workspace.read-outside', reason: '工作区外只读：读取不修改文件，记录审计后放行' };
  }

  if (action.capability === 'fs.write' && allPaths) {
    if (pathResources.some((r) => r.scope === 'input')) {
      return { decision: 'deny', ruleId: 'workspace.input-readonly', reason: 'input/ 是只读输入资源' };
    }
    if (pathResources.some((r) => r.scope === 'external')) {
      return {
        decision: 'ask',
        ruleId: 'platform.external-write',
        reason: '写入未授权外部目录需要确认：拒绝、仅本次或信任此目录',
        risk: 'write',
        memoryEligible: null,
      };
    }
    if (pathResources.every((r) => ['workspace', 'scratch', 'trusted'].includes(r.scope))) {
      const hasTrusted = pathResources.some((r) => r.scope === 'trusted');
      return hasTrusted
        ? { decision: 'allow', ruleId: 'trusted.crud', reason: '信任目录内文件操作无需审批' }
        : { decision: 'allow', ruleId: 'workspace.crud', reason: 'Workspace 内普通文件操作无需审批' };
    }
  }
  if (action.capability === 'process.exec') {
    const tier = action.shellSafety?.tier ?? 'ask';
    if (tier === 'deny') {
      return { decision: 'deny', ruleId: 'platform.catastrophic-target', reason: action.shellSafety?.reason ?? '灾难命令' };
    }
    if (tier === 'allow') {
      return { decision: 'allow', ruleId: 'shell.safe-command', reason: action.shellSafety?.reason ?? '安全只读命令' };
    }
    return {
      decision: 'ask',
      ruleId: 'platform.base-ask',
      reason: action.shellSafety?.reason ?? 'Shell 需要审批',
      memoryEligible: action.shellSafety?.sessionEligible === false ? null : 'session-shell',
    };
  }
  if (action.approvalClass === 'human_required') {
    const nonPath = action.resources.every((resource) => resource.kind !== 'path');
    return {
      decision: 'ask',
      ruleId: 'platform.human-required',
      reason: '该动作只能人工审批',
      memoryEligible: nonPath ? 'session-tool' : null,
    };
  }
  const bound = boundNonPathGrant(grant, action);
  if (bound) return bound;
  return {
    decision: 'deny',
    ruleId: 'platform.capability-not-granted',
    reason: '动作不属于当前任务授权范围',
  };
}

export function evaluatePolicy(input: PolicyInput): PolicyOutcome {
  const { action, grant, profilePolicy, platformReady } = input;
  const now = input.now ?? Date.now();

  if (
    action.subjectId !== grant.actorId
    || action.taskId !== grant.taskId
    || action.sessionId !== grant.sessionId
    || action.agentId !== grant.agentId
    || action.profileId !== grant.profileId
  ) {
    return { decision: 'deny', ruleId: 'task-grant.identity', reason: '动作与当前任务授权身份不匹配' };
  }
  if (grant.expiresAt <= now) {
    return { decision: 'deny', ruleId: 'task-grant.expired', reason: '任务授权已过期' };
  }

  const critical = action.resources.find(
    (resource) => resource.scope === 'critical' || resource.hardDenyReason !== undefined || resource.trustAnchor === true,
  );
  if (critical) {
    const alias = critical.trustAnchor === true || critical.hardDenyReason === 'alias';
    return {
      decision: 'deny',
      ruleId: alias ? 'platform.trust-anchor' : 'platform.critical-target',
      reason: alias ? '目标属于不可由普通任务修改的硬链接别名' : '目标属于不可覆盖的灾难或保留范围',
    };
  }
  if (action.hardDenyRule) {
    return { decision: 'deny', ruleId: action.hardDenyRule, reason: '命中确定性硬拒绝规则' };
  }
  if (grant.planMode === 'plan' && action.capability !== 'fs.read') {
    return { decision: 'deny', ruleId: 'plan-mode.read-only', reason: '计划模式只允许读取' };
  }
  if (!platformReady) {
    return { decision: 'deny', ruleId: 'platform.not-ready', reason: '平台无法证明所需的执行边界' };
  }

  const highRiskResource = action.resources.find(
    (resource) => resource.highRiskReason !== undefined || resource.scope === 'high-risk',
  );
  const nonPathHighRisk = action.capability !== 'fs.read'
    && action.capability !== 'fs.write'
    && action.capability !== 'process.exec'
    && action.risk === 'high-risk';
  if (highRiskResource || nonPathHighRisk) {
    return {
      decision: 'ask',
      ruleId: 'platform.high-risk-confirm',
      reason: highRiskResource?.highRiskReason
        ? `高风险目标（${highRiskResource.highRiskReason}）每次都会再次询问`
        : '高风险操作，每次都会再次询问',
      risk: 'high-risk',
      memoryEligible: null,
    };
  }
  if (action.capability === 'process.exec'
    && (action.risk === 'high-risk' || action.shellSafety?.tier === 'high-risk')) {
    return {
      decision: 'ask',
      ruleId: 'platform.high-risk-confirm',
      reason: action.shellSafety?.reason ?? '高危 shell 命令每次都会再次询问',
      risk: 'high-risk',
      memoryEligible: null,
    };
  }

  let outcome = evaluateBase(action, grant);
  if (
    outcome.decision === 'allow'
    && matchesPolicyEntry(profilePolicy.requireApproval, action)
  ) {
    outcome = {
      decision: 'ask',
      ruleId: 'profile.require-approval',
      reason: '当前 Profile 要求人工确认此能力',
      memoryEligible: null,
    };
  }
  return outcome;
}
```

- [ ] **Step 4: 删除退役的 workspace-boundary 测试并跑测试**

```bash
git rm packages/approval/test/workspace-boundary.test.ts
pnpm vitest run packages/approval/test/security-policy.test.ts
```

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/approval/src/security/policy.ts packages/approval/test/security-policy.test.ts
git commit -m "feat(approval): rewrite evaluatePolicy with unified high-risk and trusted rules"
```

---

## Task 6: 共享原子写 `atomic-file.ts` + 覆盖备份 `workspace-backup.ts` + 启动后 7 天清扫

**Files:**
- Create: `apps/desktop/electron/main/security/atomic-file.ts`
- Create: `apps/desktop/electron/main/security/workspace-backup.ts`
- Modify: `apps/desktop/electron/main/index.ts:12,92-130,268-274`
- Test: `apps/desktop/test/atomic-file.test.ts`
- Test: `apps/desktop/test/workspace-backup.test.ts`

**Interfaces:**
- Consumes: 无（文件系统原语）。
- Produces:
  - `class AtomicWriteError extends Error { code: 'IO_FAILED' | 'ATOMIC_WRITE_FAILED' | 'BACKUP_FAILED' }`
  - `async function atomicWriteText(target: string, content: string, opts?: { mustExist?: boolean; beforeRename?: () => Promise<void> }): Promise<'created' | 'modified'>`
  - `const WORKSPACE_BACKUP_TTL_DAYS = 7`
  - `class WorkspaceBackupError extends Error { code: 'BACKUP_FAILED' }`
  - `function workspaceBackupPath(dataDir: string, sessionId: string, actionId: string, canonicalPath: string): string`
  - `async function backupExistingFile(opts: { dataDir: string; sessionId: string; actionId: string; canonicalPath: string }): Promise<{ backupPath: string } | null>`
  - `async function pruneExpiredWorkspaceBackups(dataDir: string, now?: number, ttlMs?: number): Promise<number>`

- [ ] **Step 1: 写失败测试**

`apps/desktop/test/atomic-file.test.ts`：

```ts
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AtomicWriteError, atomicWriteText } from '../electron/main/security/atomic-file.js';

function dir() {
  return mkdtempSync(join(tmpdir(), 'sparkii-atomic-'));
}

describe('atomicWriteText', () => {
  it('creates a new file and leaves no temp files', async () => {
    const base = dir();
    const target = join(base, 'a.txt');
    expect(await atomicWriteText(target, 'hello')).toBe('created');
    expect(readFileSync(target, 'utf8')).toBe('hello');
    expect(readdirSync(base)).toEqual(['a.txt']);
  });

  it('replaces an existing file atomically', async () => {
    const base = dir();
    const target = join(base, 'a.txt');
    writeFileSync(target, 'old');
    expect(await atomicWriteText(target, 'new')).toBe('modified');
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(readdirSync(base)).toEqual(['a.txt']);
  });

  it('fails edit integrity when mustExist is true and target is missing', async () => {
    const target = join(dir(), 'missing.txt');
    await expect(atomicWriteText(target, 'x', { mustExist: true }))
      .rejects.toMatchObject({ code: 'ATOMIC_WRITE_FAILED' });
  });

  it('cleans the temp file and leaves the original untouched when beforeRename fails', async () => {
    const base = dir();
    const target = join(base, 'a.txt');
    writeFileSync(target, 'old-bytes');
    await expect(atomicWriteText(target, 'new', {
      beforeRename: async () => { throw new WorkspaceBackupStub(); },
    })).rejects.toMatchObject({ code: 'BACKUP_FAILED' });
    expect(readFileSync(target, 'utf8')).toBe('old-bytes');
    expect(readdirSync(base)).toEqual(['a.txt']);
  });
});

class WorkspaceBackupStub extends Error {
  readonly code = 'BACKUP_FAILED' as const;
  constructor() { super('backup failed'); }
}

it('rejects a directory target', async () => {
  const base = dir();
  const sub = join(base, 'sub');
  await import('node:fs/promises').then((fs) => fs.mkdir(sub));
  await expect(atomicWriteText(sub, 'x')).rejects.toBeInstanceOf(AtomicWriteError);
});
```

`apps/desktop/test/workspace-backup.test.ts`：

```ts
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  WORKSPACE_BACKUP_TTL_DAYS,
  backupExistingFile,
  pruneExpiredWorkspaceBackups,
  workspaceBackupPath,
} from '../electron/main/security/workspace-backup.js';

describe('workspace backup', () => {
  it('uses the documented path shape', () => {
    const path = workspaceBackupPath('C:/data', 's1', 'a1', 'C:/Users/me/a.txt');
    expect(path.replace(/\\/g, '/')).toMatch(/C:\/data\/workspace-backups\/s1\/a1\/[0-9a-f]{16}-a\.txt$/);
  });

  it('copies an existing file before overwrite and returns null for a missing file', async () => {
    const base = mkdtempSync(join(tmpdir(), 'sparkii-backup-'));
    const target = join(base, 'old.txt');
    writeFileSync(target, 'old-content');
    const backed = await backupExistingFile({ dataDir: join(base, 'data'), sessionId: 's1', actionId: 'a1', canonicalPath: target });
    expect(backed).not.toBeNull();
    expect(readFileSync(backed!.backupPath, 'utf8')).toBe('old-content');
    expect(await backupExistingFile({ dataDir: join(base, 'data'), sessionId: 's1', actionId: 'a2', canonicalPath: join(base, 'missing.txt') })).toBeNull();
  });

  it('prunes backups older than seven days only', async () => {
    const base = mkdtempSync(join(tmpdir(), 'sparkii-backup-prune-'));
    const target = join(base, 'f.txt');
    writeFileSync(target, 'x');
    const dataDir = join(base, 'data');
    const old = await backupExistingFile({ dataDir, sessionId: 's-old', actionId: 'a1', canonicalPath: target });
    const fresh = await backupExistingFile({ dataDir, sessionId: 's-new', actionId: 'a2', canonicalPath: target });
    const eightDaysAgo = new Date(Date.now() - (WORKSPACE_BACKUP_TTL_DAYS + 1) * 24 * 60 * 60 * 1000);
    utimesSync(old!.backupPath, eightDaysAgo, eightDaysAgo);
    expect(await pruneExpiredWorkspaceBackups(dataDir)).toBeGreaterThanOrEqual(1);
    expect(existsSync(old!.backupPath)).toBe(false);
    expect(existsSync(fresh!.backupPath)).toBe(true);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run apps/desktop/test/atomic-file.test.ts apps/desktop/test/workspace-backup.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现两个模块与启动清扫**

`atomic-file.ts`：

```ts
import { randomUUID } from 'node:crypto';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export class AtomicWriteError extends Error {
  constructor(
    public readonly code: 'IO_FAILED' | 'ATOMIC_WRITE_FAILED' | 'BACKUP_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'AtomicWriteError';
  }
}

export interface AtomicWriteOptions {
  mustExist?: boolean;
  beforeRename?: () => Promise<void>;
}

export async function atomicWriteText(
  target: string,
  content: string,
  opts: AtomicWriteOptions = {},
): Promise<'created' | 'modified'> {
  const temp = join(dirname(target), `.${basename(target)}.sparkii-${randomUUID()}.tmp`);
  let handle;
  try {
    const current = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (opts.mustExist && !current) {
      throw new AtomicWriteError('ATOMIC_WRITE_FAILED', 'edit target does not exist');
    }
    if (current?.isSymbolicLink()) {
      throw new AtomicWriteError('ATOMIC_WRITE_FAILED', 'write target is a symbolic link');
    }
    if (current && !current.isFile()) {
      throw new AtomicWriteError('ATOMIC_WRITE_FAILED', 'write target is not a file');
    }
    handle = await open(temp, 'wx');
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await opts.beforeRename?.();
    await rename(temp, target);
    return current ? 'modified' : 'created';
  } catch (error) {
    try { await handle?.close(); } catch { /* already closed */ }
    try { await rm(temp, { force: true }); } catch { /* cleanup best effort */ }
    if (error && typeof error === 'object' && 'code' in error) throw error;
    throw new AtomicWriteError(
      'ATOMIC_WRITE_FAILED',
      error instanceof Error ? error.message : String(error),
    );
  }
}
```

`workspace-backup.ts`：

```ts
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export const WORKSPACE_BACKUP_TTL_DAYS = 7;
const TTL_MS = WORKSPACE_BACKUP_TTL_DAYS * 24 * 60 * 60 * 1000;

export class WorkspaceBackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceBackupError';
  }
  readonly code = 'BACKUP_FAILED' as const;
}

export function workspaceBackupPath(
  dataDir: string,
  sessionId: string,
  actionId: string,
  canonicalPath: string,
): string {
  const key = createHash('sha256')
    .update(canonicalPath.replace(/\\/g, '/').toLowerCase())
    .digest('hex')
    .slice(0, 16);
  return join(dataDir, 'workspace-backups', sessionId, actionId, `${key}-${basename(canonicalPath)}`);
}

export async function backupExistingFile(opts: {
  dataDir: string;
  sessionId: string;
  actionId: string;
  canonicalPath: string;
}): Promise<{ backupPath: string } | null> {
  let info;
  try {
    info = await lstat(opts.canonicalPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new WorkspaceBackupError(error instanceof Error ? error.message : String(error));
  }
  if (!info.isFile()) return null;
  const backupPath = workspaceBackupPath(opts.dataDir, opts.sessionId, opts.actionId, opts.canonicalPath);
  try {
    await mkdir(dirname(backupPath), { recursive: true });
    await copyFile(opts.canonicalPath, backupPath);
  } catch (error) {
    throw new WorkspaceBackupError(error instanceof Error ? error.message : String(error));
  }
  return { backupPath };
}

async function removeOldEntries(dir: string, cutoff: number): Promise<number> {
  let removed = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    // 清理绝不跟随符号链接/junction；遇到链接直接跳过（避免用户可控 basename 引向外部目录）。
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      removed += await removeOldEntries(full, cutoff);
      const left = await readdir(full).catch(() => [] as string[]);
      if (left.length === 0) await rm(full, { recursive: true, force: true });
      continue;
    }
    const info = await lstat(full).catch(() => undefined);
    if (info && !info.isSymbolicLink() && info.mtimeMs < cutoff) {
      await rm(full, { force: true });
      removed += 1;
    }
  }
  return removed;
}

export async function pruneExpiredWorkspaceBackups(
  dataDir: string,
  now = Date.now(),
  ttlMs = TTL_MS,
): Promise<number> {
  return removeOldEntries(join(dataDir, 'workspace-backups'), now - ttlMs);
}
```

`apps/desktop/electron/main/index.ts`：在 `scheduleAuditMaintenance` 之后新增：

```ts
function scheduleWorkspaceBackupPrune(runtime: Runtime, logger: Logger): void {
  const timer = setTimeout(() => {
    void pruneExpiredWorkspaceBackups(runtime.dataDir).then((removed) => {
      if (removed > 0) {
        void logger.log({ level: 'info', msg: 'workspace backups pruned', ctx: { removed } });
      }
    }).catch((error) => {
      void logger.log({
        level: 'warn',
        msg: 'workspace backup prune failed',
        ctx: { error: error instanceof Error ? error.message : String(error) },
      });
    });
  }, 8_000);
  timer.unref?.();
}
```

文件顶部导入 `pruneExpiredWorkspaceBackups`（`import { pruneExpiredWorkspaceBackups } from './security/workspace-backup.js';`），在 `scheduleAuditMaintenance(rt, logger);` 下一行调用 `scheduleWorkspaceBackupPrune(rt, logger);`。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run apps/desktop/test/atomic-file.test.ts apps/desktop/test/workspace-backup.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/atomic-file.ts apps/desktop/electron/main/security/workspace-backup.ts apps/desktop/electron/main/index.ts apps/desktop/test/atomic-file.test.ts apps/desktop/test/workspace-backup.test.ts
git commit -m "feat(security): add shared atomic write, backup and startup prune"
```

---

## Task 7: `ExecutionAuthorization` + scope-aware `workspace-executor` + capability-gateway/document-access P0 过渡

**Files:**
- Modify: `apps/desktop/electron/main/security/workspace-executor.ts:1-469`
- Modify: `packages/approval/src/security/capability-gateway.ts:55-65`
- Modify: `apps/desktop/electron/main/security/document-access.ts:1-41`
- Test: `apps/desktop/test/workspace-executor.test.ts`
- Test: `packages/approval/test/capability-gateway.test.ts`
- Test: `apps/desktop/test/document-access.test.ts`

**Interfaces:**
- Consumes: `ExecutionAuthorization`, `HardDenyReason`, `HighRiskReason`, `ResourceScope`（Task 1）；`atomicWriteText` / `AtomicWriteError` / `backupExistingFile`（Task 6）。
- Produces:
  - `WorkspaceExecutionCode` 增加 `'BACKUP_FAILED' | 'ATOMIC_WRITE_FAILED' | 'HIGH_RISK_UNAPPROVED' | 'AUTHORIZATION_INVALID'`
  - `WorkspaceExecutionResult` 增加 `backupPath?: string`
  - `createWorkspaceExecutor(opts: { probe: WorkspacePathProbe; dataDir: string; trustedDirs?: () => string[]; trustAnchors?: string[] }): WorkspaceExecutor`
  - `execute(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization): Promise<WorkspaceExecutionResult>`
  - 允许写/删/移的 scope：`workspace`、`scratch`、`trusted`、`external`、`high-risk`；`input` 拒绝；`critical`/`hardDenyReason`/alias `trustAnchor` 拒绝；高危及 `highRiskReason` 需要 `auth.approvedHighRisk === true`。
  - `DocumentReadAuthorization` 失败 code 增加 `'HIGH_RISK_DENIED'`；P0 过渡：`document.read` 对高危/信任目录仍拒绝。

- [ ] **Step 1: 写失败测试**

`apps/desktop/test/workspace-executor.test.ts`：先加共享辅助并修改现有调用：

```ts
import {
  type ExecutionAuthorization,
  type SecurityAction,
  type ResourceRef,
} from '@sparkii/approval';

function authFor(a: SecurityAction, approvedHighRisk = false): ExecutionAuthorization {
  return { approvedHighRisk, actionId: a.id, approvedPayloadHash: a.payloadHash };
}

function executor(s: ReturnType<typeof setup>, trusted: string[] = []) {
  return createWorkspaceExecutor({
    probe: probe(),
    dataDir: join(s.base, 'data'),
    trustedDirs: () => trusted,
  });
}
```

所有旧 `executor.execute(action(...), grant)` 调用改为：

```ts
const a = action('write', { path: target, content: 'x' }, [resource(target)]);
await executor(s).execute(a, s.grant, authFor(a));
```

新增用例：

```ts
it('writes to an external scope target without requiring it under workspaceRoot', async () => {
  const s = setup();
  const external = join(s.base, 'outside', 'nested', 'a.txt');
  const a = action('write', { path: external, content: 'ok' }, [resource(external, 'external')]);
  const result = await executor(s).execute(a, s.grant, authFor(a));
  expect(readFileSync(external, 'utf8')).toBe('ok');
  expect(result.path).toBe(external);
});

it('creates missing directories under a trusted directory but rejects outside trusted roots', async () => {
  const s = setup();
  const trustedRoot = join(s.base, 'trusted');
  mkdirSync(trustedRoot, { recursive: true });
  const target = join(trustedRoot, 'new', 'a.txt');
  const a = action('write', { path: target, content: 't' }, [resource(target, 'trusted')]);
  await executor(s, [trustedRoot]).execute(a, s.grant, authFor(a));
  expect(readFileSync(target, 'utf8')).toBe('t');

  const evil = action('write', { path: target, content: 'x' }, [resource(target, 'trusted')]);
  await expect(executor(s, []).execute(evil, s.grant, authFor(evil)))
    .rejects.toMatchObject({ code: 'SCOPE_DENIED' });
});

it('requires approvedHighRisk for high-risk targets and writes when authorized', async () => {
  const s = setup();
  const highRiskDir = join(s.base, 'data-dir');
  mkdirSync(highRiskDir, { recursive: true });
  const target = join(highRiskDir, 'probe.txt');
  const res = { ...resource(target, 'high-risk') };
  const a = action('write', { path: target, content: 'ok' }, [res]);
  await expect(executor(s).execute(a, s.grant, authFor(a, false)))
    .rejects.toMatchObject({ code: 'HIGH_RISK_UNAPPROVED' });
  await executor(s).execute(a, s.grant, authFor(a, true));
  expect(readFileSync(target, 'utf8')).toBe('ok');
});

it('rejects a stale authorization binding', async () => {
  const s = setup();
  const target = join(s.workspace, 'a.txt');
  const a = action('write', { path: target, content: 'x' }, [resource(target)]);
  await expect(executor(s).execute(a, s.grant, {
    approvedHighRisk: false, actionId: a.id, approvedPayloadHash: 'wrong',
  })).rejects.toMatchObject({ code: 'AUTHORIZATION_INVALID' });
});

it('backs up an existing workspace file and restores it when the write fails', async () => {
  const s = setup();
  const target = join(s.workspace, 'a.txt');
  writeFileSync(target, 'old');
  const a = action('write', { path: target, content: 'new' }, [resource(target)]);
  const result = await executor(s).execute(a, s.grant, authFor(a));
  expect(readFileSync(target, 'utf8')).toBe('new');
  expect(result.backupPath && readFileSync(result.backupPath, 'utf8')).toBe('old');

  const badDataDir = join(s.base, 'not-a-dir');
  writeFileSync(badDataDir, 'file');
  const failing = createWorkspaceExecutor({ probe: probe(), dataDir: badDataDir });
  const a2 = action('write', { path: target, content: 'fail' }, [resource(target)]);
  a2.id = 'a-fail';
  const a2Auth = authFor(a2);
  await expect(failing.execute(a2, s.grant, a2Auth)).rejects.toMatchObject({ code: 'BACKUP_FAILED' });
  expect(readFileSync(target, 'utf8')).toBe('new');
});

it('rejects critical scopes, hard-link aliases, reserved targets and input writes', async () => {
  const s = setup();
  const target = join(s.workspace, 'alias.txt');
  writeFileSync(join(s.workspace, 'orig.txt'), 'x');
  linkSync(join(s.workspace, 'orig.txt'), target);
  const alias = action('write', { path: target, content: 'x' }, [{
    ...resource(target),
    hardDenyReason: 'alias',
    trustAnchor: true,
    scope: 'critical',
  }]);
  await expect(executor(s).execute(alias, s.grant, authFor(alias)))
    .rejects.toMatchObject({ code: 'CRITICAL_TARGET' });
  const input = action('write', { path: join(s.base, 'input.txt'), content: 'x' }, [resource(join(s.base, 'input.txt'), 'input')]);
  await expect(executor(s).execute(input, s.grant, authFor(input)))
    .rejects.toMatchObject({ code: 'SCOPE_DENIED' });
});
```

（`authFor` 用于旧 `delete`/`move` 用例；`action` 夹具的 `risk` 保持 `'write'`。若 `a2.id` 是只读属性，改为在 `action()` 增加可选 `id` 参数：`function action(toolName, args, resources, id = 'a-' + toolName)`。）

`packages/approval/test/capability-gateway.test.ts` 新增：

```ts
it('allows a high-risk resource and rejects hardDenyReason/critical/alias', () => {
  const base = action([{ kind: 'path', value: 'C:/data/probe.txt', scope: 'high-risk', highRiskReason: 'app-data' }]);
  expect(() => gateway.issue(base, grant)).not.toThrow();
  for (const resource of [
    { ...base.resources[0], scope: 'critical' as const, hardDenyReason: 'root' as const },
    { ...base.resources[0], scope: 'critical' as const, hardDenyReason: 'alias' as const, trustAnchor: true },
  ]) {
    expect(() => gateway.issue({ ...base, resources: [resource] }, grant)).toThrow();
  }
});
```

`apps/desktop/test/document-access.test.ts` 新增：

```ts
it('keeps P0 document.read denied for high-risk and trusted targets without crashing', async () => {
  const highRisk = await authorizeDocumentReadPaths(['C:/ws/.env'], grant, normalizer);
  expect(highRisk).toMatchObject({ ok: false, code: 'HIGH_RISK_DENIED' });
  const trusted = await authorizeDocumentReadPaths(['C:/trusted/a.docx'], grant, normalizerWithTrusted);
  expect(trusted).toMatchObject({ ok: false, code: 'SCOPE_DENIED' });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run apps/desktop/test/workspace-executor.test.ts packages/approval/test/capability-gateway.test.ts apps/desktop/test/document-access.test.ts`
Expected: FAIL（`execute` 第三参数/auth/外部 scope/backup 尚未实现，document.read 未返回 HIGH_RISK_DENIED）。

- [ ] **Step 3: 实现 executor / gateway / document-access**

`workspace-executor.ts` 关键实现：

```ts
import type { ExecutionAuthorization, HardDenyReason } from '@sparkii/approval';
import { atomicWriteText } from './atomic-file.js';
import { backupExistingFile } from './workspace-backup.js';

export type WorkspaceExecutionCode =
  | 'UNSUPPORTED_TOOL'
  | 'SCOPE_DENIED'
  | 'DENIED'
  | 'CRITICAL_TARGET'
  | 'TRUST_ANCHOR'
  | 'HIGH_RISK_UNAPPROVED'
  | 'AUTHORIZATION_INVALID'
  | 'TARGET_CHANGED'
  | 'PAYLOAD_CHANGED'
  | 'PARENT_CHANGED'
  | 'REPARSE_POINT'
  | 'HARDLINK_ALIAS'
  | 'TARGET_INVALID'
  | 'WORKSPACE_CHANGED'
  | 'BACKUP_FAILED'
  | 'ATOMIC_WRITE_FAILED'
  | 'IO_FAILED';

export interface WorkspaceExecutionResult {
  path: string;
  changes: WorkspaceChange[];
  backupPath?: string;
}

export interface WorkspaceExecutor {
  execute(
    action: SecurityAction,
    grant: TaskGrant,
    auth: ExecutionAuthorization,
  ): Promise<WorkspaceExecutionResult>;
  ensureWorkspace(grant: TaskGrant): Promise<WorkspacePathInfo>;
  liveWorkspaceIdentity(taskId: string): string | undefined;
}

export function createWorkspaceExecutor(opts: {
  probe: WorkspacePathProbe;
  dataDir: string;
  trustedDirs?: () => string[];
  trustAnchors?: string[];
}) {
  const trustedDirs = opts.trustedDirs ?? (() => []);

  const assertNoReparseAncestors = async (
    target: string,
    stopRoot?: string,
  ): Promise<void> => {
    let current = resolve(target);
    for (;;) {
      const info = await inspect(current);
      if (info.isReparsePoint) {
        throw new WorkspaceExecutionError('REPARSE_POINT', `path component is a reparse point: ${current}`);
      }
      if (stopRoot && equalPath(current, stopRoot)) break;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };

  const verifyResource = async (
    action: SecurityAction,
    grant: TaskGrant,
    resource: ResourceRef,
    auth: ExecutionAuthorization,
  ): Promise<WorkspacePathInfo> => {
    if (resource.scope === 'critical' || resource.hardDenyReason !== undefined) {
      throw new WorkspaceExecutionError('CRITICAL_TARGET', `workspace mutation is not allowed for ${resource.scope}`);
    }
    if (resource.trustAnchor) {
      throw new WorkspaceExecutionError('TRUST_ANCHOR', 'workspace mutation target is a protected alias');
    }
    if (resource.scope === 'input') {
      throw new WorkspaceExecutionError('SCOPE_DENIED', 'input resources are read-only');
    }
    const highRisk = resource.scope === 'high-risk' || resource.highRiskReason !== undefined;
    if (highRisk && auth.approvedHighRisk !== true) {
      throw new WorkspaceExecutionError('HIGH_RISK_UNAPPROVED', 'high-risk target requires approved execution authorization');
    }
    if (!['workspace', 'scratch', 'trusted', 'external', 'high-risk'].includes(resource.scope)) {
      throw new WorkspaceExecutionError('SCOPE_DENIED', `scope ${resource.scope} is not writable`);
    }

    const inspected = await inspect(resource.value);
    if (isPlatformReservedPath(inspected.canonicalPath)) {
      throw new WorkspaceExecutionError('DENIED', '.sparkii 是平台保留目录');
    }
    const trustedRoot = resource.scope === 'trusted'
      ? trustedDirs().find((dir) => isInside(dir, inspected.canonicalPath))
      : undefined;
    if (resource.scope === 'trusted' && !trustedRoot) {
      throw new WorkspaceExecutionError('SCOPE_DENIED', 'target is no longer inside a trusted directory');
    }
    const stopRoot = resource.scope === 'workspace'
      ? grant.workspaceRoot
      : resource.scope === 'scratch'
        ? grant.scratchRoot
        : resource.scope === 'trusted'
          ? trustedRoot
          : undefined;
    await assertNoReparseAncestors(inspected.canonicalPath, stopRoot);
    if (inspected.exists) {
      const current = await lstat(inspected.canonicalPath, { bigint: true });
      if (!current.isDirectory() && current.nlink > 1n) {
        throw new WorkspaceExecutionError('HARDLINK_ALIAS', 'workspace file has multiple hard links');
      }
    }
    if (inspected.isReparsePoint) {
      throw new WorkspaceExecutionError('REPARSE_POINT', 'workspace mutation target is a reparse point');
    }
    if (resource.scope === 'workspace' && !isInside(grant.workspaceRoot, inspected.canonicalPath)) {
      throw new WorkspaceExecutionError('SCOPE_DENIED', 'target escaped the current workspace');
    }
    if (resource.scope === 'scratch' && !isInside(grant.scratchRoot, inspected.canonicalPath)) {
      throw new WorkspaceExecutionError('SCOPE_DENIED', 'target escaped the task scratch root');
    }
    if (resource.scope === 'trusted' && trustedDirs().some((dir) => equalPath(dir, inspected.canonicalPath))) {
      throw new WorkspaceExecutionError('CRITICAL_TARGET', 'a trusted directory root cannot be replaced');
    }
    if (resource.identity && resource.identity !== inspected.identity) {
      throw new WorkspaceExecutionError('TARGET_CHANGED', 'target identity changed after normalization');
    }
    const parent = await inspect(dirname(inspected.canonicalPath));
    if (resource.parentIdentity && resource.parentIdentity !== parent.identity) {
      throw new WorkspaceExecutionError('PARENT_CHANGED', 'target parent identity changed after normalization');
    }
    if (
      equalPath(inspected.canonicalPath, grant.workspaceRoot)
      || equalPath(inspected.canonicalPath, dirname(grant.workspaceRoot))
    ) {
      throw new WorkspaceExecutionError('CRITICAL_TARGET', 'the workspace root or its parent cannot be replaced');
    }
    return inspected;
  };

  const ensureAuthorizedDirectory = async (
    targetDir: string,
    boundaryRoot?: string,
  ): Promise<void> => {
    const targetInfo = await inspect(targetDir);
    const anchor = targetInfo.nearestExistingAncestor;
    const anchorInfo = await inspect(anchor);
    if (anchorInfo.isReparsePoint || !anchorInfo.isDirectory) {
      throw new WorkspaceExecutionError('REPARSE_POINT', 'authorized ancestor is not a real directory');
    }
    if (boundaryRoot && !isInside(boundaryRoot, anchor)) {
      throw new WorkspaceExecutionError('SCOPE_DENIED', 'directory chain escaped its trusted boundary');
    }
    if (targetInfo.exists) return;
    const rel = relative(resolve(anchor), resolve(targetDir));
    let current = resolve(anchor);
    for (const segment of rel.split(/[\\/]+/).filter(Boolean)) {
      current = join(current, segment);
      try {
        await mkdir(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new WorkspaceExecutionError('IO_FAILED', error instanceof Error ? error.message : String(error));
        }
      }
      const info = await lstat(current, { bigint: true });
      const probed = await inspect(current);
      if (!info.isDirectory() || info.isSymbolicLink() || probed.isReparsePoint) {
        throw new WorkspaceExecutionError(
          probed.isReparsePoint || info.isSymbolicLink() ? 'REPARSE_POINT' : 'TARGET_INVALID',
          `authorized directory segment is not a real directory: ${current}`,
        );
      }
    }
  };

  return {
    liveWorkspaceIdentity: (taskId) => liveWorkspaceIdentity.get(taskId),
    async ensureWorkspace(grant) {
      await ensureRoot(grant, 'workspace');
      return inspect(grant.workspaceRoot);
    },
    async execute(action, grant, auth) {
      if (action.capability !== 'fs.write') {
        throw new WorkspaceExecutionError('UNSUPPORTED_TOOL', `workspace executor cannot perform ${action.capability}`);
      }
      if (!auth || auth.actionId !== action.id || auth.approvedPayloadHash !== action.payloadHash) {
        throw new WorkspaceExecutionError('AUTHORIZATION_INVALID', 'execution authorization does not match this action');
      }
      if (hashPayload(action.payload) !== action.payloadHash) {
        throw new WorkspaceExecutionError('PAYLOAD_CHANGED', 'action payload changed after normalization');
      }
      await verifyWorkspaceRoot(grant);

      if (action.toolName === 'write' || action.toolName === 'edit') {
        const resource = resourceFor(action, 0);
        const target = await verifyResource(action, grant, resource, auth);
        if (resource.scope === 'workspace' || resource.scope === 'scratch') {
          const baseRoot = await ensureRoot(grant, resource.scope);
          await ensureDirectoryChain(baseRoot, dirname(target.canonicalPath));
        } else {
          const trustedRoot = resource.scope === 'trusted'
            ? trustedDirs().find((dir) => isInside(dir, target.canonicalPath))
            : undefined;
          await ensureAuthorizedDirectory(dirname(target.canonicalPath), trustedRoot);
        }
        const content = String((action.payload as Record<string, unknown>)?.content ?? '');
        let backupPath: string | undefined;
        const kind = await atomicWriteText(target.canonicalPath, content, {
          mustExist: action.toolName === 'edit',
          beforeRename: async () => {
            const backup = await backupExistingFile({
              dataDir: opts.dataDir,
              sessionId: action.sessionId,
              actionId: action.id,
              canonicalPath: target.canonicalPath,
            });
            backupPath = backup?.backupPath;
          },
        }).catch((error: unknown) => {
          const code = (error as { code?: string } | undefined)?.code;
          if (code === 'BACKUP_FAILED') {
            throw new WorkspaceExecutionError('BACKUP_FAILED', error instanceof Error ? error.message : String(error));
          }
          if (code === 'ATOMIC_WRITE_FAILED' || code === 'IO_FAILED') {
            throw new WorkspaceExecutionError(code, error instanceof Error ? error.message : String(error));
          }
          throw new WorkspaceExecutionError('IO_FAILED', error instanceof Error ? error.message : String(error));
        });
        return {
          path: target.canonicalPath,
          changes: [{ path: target.canonicalPath, kind }],
          ...(backupPath ? { backupPath } : {}),
        };
      }

      if (action.toolName === 'delete') {
        const resource = resourceFor(action, 0);
        const target = await verifyResource(action, grant, resource, auth);
        if (!target.exists) {
          throw new WorkspaceExecutionError('TARGET_INVALID', 'delete target does not exist');
        }
        const deleted = await collectTree(target.canonicalPath);
        const current = await inspect(target.canonicalPath);
        if (current.identity !== target.identity) {
          throw new WorkspaceExecutionError('TARGET_CHANGED', 'delete target changed immediately before removal');
        }
        try {
          await rm(target.canonicalPath, { recursive: true, force: false });
        } catch (error) {
          throw new WorkspaceExecutionError('IO_FAILED', error instanceof Error ? error.message : String(error));
        }
        return {
          path: target.canonicalPath,
          changes: deleted.map((path) => ({ path, kind: 'deleted' as const })),
        };
      }

      if (action.toolName === 'move') {
        const sourceResource = resourceFor(action, 0);
        const destinationResource = resourceFor(action, 1);
        const source = await verifyResource(action, grant, sourceResource, auth);
        const destination = await verifyResource(action, grant, destinationResource, auth);
        if (!source.exists) {
          throw new WorkspaceExecutionError('TARGET_INVALID', 'move source does not exist');
        }
        if (destination.exists) {
          throw new WorkspaceExecutionError('TARGET_INVALID', 'move destination already exists');
        }
        await collectTree(source.canonicalPath);
        if (destinationResource.scope === 'workspace' || destinationResource.scope === 'scratch') {
          const baseRoot = await ensureRoot(grant, destinationResource.scope);
          await ensureDirectoryChain(baseRoot, dirname(destination.canonicalPath));
        } else {
          const trustedRoot = destinationResource.scope === 'trusted'
            ? trustedDirs().find((dir) => isInside(dir, destination.canonicalPath))
            : undefined;
          await ensureAuthorizedDirectory(dirname(destination.canonicalPath), trustedRoot);
        }
        try {
          await rename(source.canonicalPath, destination.canonicalPath);
        } catch (error) {
          throw new WorkspaceExecutionError('IO_FAILED', error instanceof Error ? error.message : String(error));
        }
        return {
          path: destination.canonicalPath,
          changes: [{ path: source.canonicalPath, to: destination.canonicalPath, kind: 'moved' }],
        };
      }

      throw new WorkspaceExecutionError('UNSUPPORTED_TOOL', `unsupported workspace tool: ${action.toolName}`);
    },
  };
}
```

保留现有 `ensureRoot`/`ensureDirectoryChain`/`collectTree` 实现；删除旧 `atomicWrite` 函数（已由 `atomicWriteText` 替换）；`verifyResource` 中删除 `isTrustAnchorPath` 检查与旧 `external/input` 一刀切拒绝。

`capability-gateway.ts`：`issue()` 的拒绝条件改为：

```ts
    if (action.resources.some((resource) =>
      resource.scope === 'critical'
      || resource.hardDenyReason !== undefined
      || resource.trustAnchor === true,
    )) {
      throw new CapabilityGatewayError('CRITICAL_TARGET', 'hard-denied target');
    }
```

`document-access.ts`：

```ts
export type DocumentReadAuthorization =
  | { ok: true; paths: string[] }
  | { ok: false; code: 'SCOPE_DENIED' | 'TRUST_ANCHOR' | 'HIGH_RISK_DENIED'; message: string };

export async function authorizeDocumentReadPaths(
  paths: string[],
  grant: TaskGrant,
  normalizer: Pick<ActionNormalizer, 'authorizeRead'>,
): Promise<DocumentReadAuthorization> {
  const canonical: string[] = [];
  for (const path of paths) {
    const resource = await normalizer.authorizeRead(path, grant);
    if (resource.scope === 'critical' || resource.hardDenyReason !== undefined || resource.trustAnchor === true) {
      return {
        ok: false,
        code: 'TRUST_ANCHOR',
        message: `document.read is denied for a protected target: ${resource.value}`,
      };
    }
    if (resource.highRiskReason !== undefined || resource.scope === 'high-risk') {
      return {
        ok: false,
        code: 'HIGH_RISK_DENIED',
        message: `document.read does not cover high-risk targets in P0: ${resource.value}`,
      };
    }
    if (
      resource.scope !== 'workspace'
      && resource.scope !== 'input'
      && resource.scope !== 'scratch'
    ) {
      return {
        ok: false,
        code: 'SCOPE_DENIED',
        message: `document.read target is outside the current task: ${resource.value}`,
      };
    }
    canonical.push(resource.value);
  }
  return { ok: true, paths: canonical };
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run apps/desktop/test/workspace-executor.test.ts packages/approval/test/capability-gateway.test.ts apps/desktop/test/document-access.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/workspace-executor.ts packages/approval/src/security/capability-gateway.ts apps/desktop/electron/main/security/document-access.ts apps/desktop/test/workspace-executor.test.ts packages/approval/test/capability-gateway.test.ts apps/desktop/test/document-access.test.ts
git commit -m "feat(security): make workspace executor scope-aware with execution authorization"
```

---

## Task 8: Main 会话审批记忆 `approval-memory.ts`

**Files:**
- Create: `apps/desktop/electron/main/security/approval-memory.ts`
- Test: `apps/desktop/test/approval-memory.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces:
  - `interface SessionApprovalMemory { allowsShell(sessionId: string): boolean; grantShell(sessionId: string): void; allowsTool(sessionId: string, toolName: string, resourceKey: string): boolean; grantTool(sessionId: string, toolName: string, resourceKey: string): void; clearSession(sessionId: string): void; clear(): void }`
  - `function createSessionApprovalMemory(): SessionApprovalMemory`
  - 键：shell 为 `sessionId + 'shell'`；工具为 `sessionId + toolName + resourceKey`；仅内存，不写 JSONL/settings，不跨重启。

- [ ] **Step 1: 写失败测试 `apps/desktop/test/approval-memory.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { createSessionApprovalMemory } from '../electron/main/security/approval-memory.js';

describe('SessionApprovalMemory', () => {
  it('remembers ordinary shell per session only', () => {
    const memory = createSessionApprovalMemory();
    expect(memory.allowsShell('s1')).toBe(false);
    memory.grantShell('s1');
    expect(memory.allowsShell('s1')).toBe(true);
    expect(memory.allowsShell('s2')).toBe(false);
    memory.clearSession('s1');
    expect(memory.allowsShell('s1')).toBe(false);
  });

  it('keys tool memory by session + toolName + resourceKey', () => {
    const memory = createSessionApprovalMemory();
    memory.grantTool('s1', 'tender.status', 'tender-1');
    expect(memory.allowsTool('s1', 'tender.status', 'tender-1')).toBe(true);
    expect(memory.allowsTool('s1', 'tender.status', 'tender-2')).toBe(false);
    expect(memory.allowsTool('s2', 'tender.status', 'tender-1')).toBe(false);
    memory.clear();
    expect(memory.allowsTool('s1', 'tender.status', 'tender-1')).toBe(false);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run apps/desktop/test/approval-memory.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `approval-memory.ts`**

```ts
/**
 * Per-session approval memory. It lives only in Main memory: never written to
 * JSONL or settings and lost on app exit / session close. High-risk and
 * requireApproval asks are never eligible and never consult this store.
 */
export interface SessionApprovalMemory {
  allowsShell(sessionId: string): boolean;
  grantShell(sessionId: string): void;
  allowsTool(sessionId: string, toolName: string, resourceKey: string): boolean;
  grantTool(sessionId: string, toolName: string, resourceKey: string): void;
  clearSession(sessionId: string): void;
  clear(): void;
}

function shellKey(sessionId: string): string {
  return `${sessionId}shell`;
}

function toolKey(sessionId: string, toolName: string, resourceKey: string): string {
  return `${sessionId}${toolName}${resourceKey}`;
}

export function createSessionApprovalMemory(): SessionApprovalMemory {
  const shellGrants = new Set<string>();
  const toolGrants = new Set<string>();
  return {
    allowsShell: (sessionId) => shellGrants.has(shellKey(sessionId)),
    grantShell: (sessionId) => { shellGrants.add(shellKey(sessionId)); },
    allowsTool: (sessionId, toolName, resourceKey) =>
      toolGrants.has(toolKey(sessionId, toolName, resourceKey)),
    grantTool: (sessionId, toolName, resourceKey) => {
      toolGrants.add(toolKey(sessionId, toolName, resourceKey));
    },
    clearSession: (sessionId) => {
      shellGrants.delete(shellKey(sessionId));
      const prefix = `${sessionId}`;
      for (const key of [...toolGrants]) {
        if (key.startsWith(prefix)) toolGrants.delete(key);
      }
    },
    clear: () => { shellGrants.clear(); toolGrants.clear(); },
  };
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run apps/desktop/test/approval-memory.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/approval-memory.ts apps/desktop/test/approval-memory.test.ts
git commit -m "feat(security): add session approval memory store"
```

---

## Task 9: RuntimeActionRouter 重构（session memory / ExecutionAuthorization / 新 ApprovalResolution / 无 reviewer）

**Files:**
- Modify: `apps/desktop/electron/main/security/runtime-action-router.ts:1-650`
- Test: `apps/desktop/test/runtime-action-router.test.ts`（重写 harness 与受影响用例，删除 reviewer/auto_review/task-scope 用例，新增 P0-A3/A5/A10/A13 规则用例）

**Interfaces:**
- Consumes: `SessionApprovalMemory`（Task 8）；`ExecutionAuthorization`（Task 1）；`PolicyOutcome.risk/memoryEligible`（Task 5）；`SecurityAction.shellMeta`（Task 4）。
- Produces:
  - `type ApprovalResolution = { choice: 'deny' } | { choice: 'once' | 'session' | 'trust-dir'; proposalId: string }`
  - `RuntimeActionRouterOptions`：删除 `shellGrants`/`reviewerModel`/`reviewerPolicyVersion`/`userTaskOf`/`reviewShell`；新增 `approvalMemory: SessionApprovalMemory`、`trustDirectory(action: SecurityAction, grant: TaskGrant): Promise<{ ok: true; rollback?: () => Promise<void> } | { ok: false; code: string; message: string }>`；`execute(action, grant, auth: ExecutionAuthorization)`；`requestApproval(action, grant, outcome: PolicyOutcome)`。
  - 审计 `payloadSummary`：有 `action.shellMeta` 时为 `JSON.stringify({ ruleId, reason, ...shellMeta })`，否则维持 `${ruleId}: ${reason}`。
  - session 记忆命中时不再发 `action.ask`，直接 `action.allowed`（ruleId `session-memory.shell` / `session-memory.tool`）。
  - 用户批准 scope 校验：`session` 仅 `memoryEligible==='session-shell'|'session-tool'` 且非高危有效；`trust-dir` 仅 `platform.external-write` 且非高危有效；否则写 `action.denied` 并返回 `INVALID_APPROVAL_SCOPE`，**不写 `action.approved`**。
  - `action.approved` 在 scope/`trustDirectory` 校验全部成功后用 `auditDecision`（不吞错）写入；写入失败回滚本次新信任目录（`trustDirectory` 返回的 `rollback`）并返回 `AUDIT_FAILED` 且不执行；session 的 `approval.session-granted` 也在授予内存记忆前审计，失败则不授予记忆且不执行（不回滚旧记忆，明确接受若 action.approved 已写则该审计边缘已发生但动作不执行）；返回的 allow outcome 保留 `risk` 且 `memoryEligible: null`。

- [ ] **Step 1: 写失败测试（重写 `runtime-action-router.test.ts` harness）**

harness 关键替换：

```ts
import { createSessionApprovalMemory } from '../electron/main/security/approval-memory.js';

interface HarnessOptions {
  platformReady?: (action: SecurityAction) => boolean;
  profilePolicy?: Partial<PlatformProfilePolicy>;
  approval?: ApprovalResolution;
  canonicalApproval?: (action: SecurityAction) => SecurityAction | null;
  allowShellExecution?: boolean;
  onAudit?: (event: Record<string, unknown>) => void | Promise<void>;
  trustDir?: { ok: true; rollback?: () => Promise<void> } | { ok: false; code: string; message: string };
}

const approvalMemory = createSessionApprovalMemory();
const execute = vi.fn(async (_action: SecurityAction, _grant: TaskGrant, _auth: ExecutionAuthorization) => ({ result: { ok: true } }));
const requestApproval = vi.fn(async (_action: SecurityAction, _grant: TaskGrant, _outcome: PolicyOutcome): Promise<ApprovalResolution> =>
  options.approval ?? { choice: 'once', proposalId: 'proposal-1' });
const trustDirectory = vi.fn(async () => options.trustDir ?? { ok: true as const });
const router = createRuntimeActionRouter({
  allowShellExecution: options.allowShellExecution ?? true,
  lifecycle,
  normalizer: createActionNormalizer({ descriptors: DEFAULT_TOOL_DESCRIPTORS, protectedRoots, probe }),
  profilePolicyOf: () => ({
    defaultPermissionMode: 'ask',
    allowedPermissionModes: ['ask'],
    requireApproval: [],
    timeoutMs: 300_000,
    ...options.profilePolicy,
  }),
  platformReady: options.platformReady ?? (() => true),
  execute, requestApproval, validateApproval, revalidate,
  approvalMemory,
  trustDirectory,
  audit: { append: async (event) => { await options.onAudit?.(event); auditEvents.push(event); } },
  actor: () => 'u1', platformName: 'win32', sandboxVersion: 'test',
});
```

保留的用例（改写断言）：

```ts
it('allows a safe external read with no approval', async () => {
  const out = await router.route({ requestId: 'r1', toolName: 'read', args: { path: 'C:/outside/a.txt' } }, 's1');
  expect(out.status).toBe('executed');
  expect(requestApproval).not.toHaveBeenCalled();
  expect(execute.mock.calls[0][2]).toMatchObject({ approvedHighRisk: false });
});

it('asks once for an external write, writes after once approval and asks again next time', async () => {
  const h = harness();
  const req = { requestId: 'r1', toolName: 'write', args: { path: 'C:/outside/a.txt', content: 'x' } };
  expect((await h.router.route(req, 's1')).status).toBe('executed');
  expect(h.requestApproval).toHaveBeenCalledTimes(1);
  expect(h.requestApproval.mock.calls[0][2]).toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
  await h.router.route({ ...req, requestId: 'r2' }, 's1');
  expect(h.requestApproval).toHaveBeenCalledTimes(2);
});

it('rejects session/trust-dir scope where not eligible without writing action.approved', async () => {
  const h = harness({ approval: { choice: 'session', proposalId: 'p1' } });
  const out = await h.router.route({ requestId: 'r1', toolName: 'write', args: { path: 'C:/outside/a.txt', content: 'x' } }, 's1');
  expect(out).toMatchObject({ status: 'denied', error: { code: 'INVALID_APPROVAL_SCOPE' } });
  expect(h.execute).not.toHaveBeenCalled();
  expect(h.auditEvents.some((e) => e.action === 'action.approved')).toBe(false);
  expect(h.auditEvents.some((e) => e.action === 'action.denied')).toBe(true);
});

it('fails closed without execution when the approval decision audit cannot be written', async () => {
  const h = harness({
    approval: { choice: 'once', proposalId: 'p1' },
    onAudit: (event) => { if (event.action === 'action.approved') throw new Error('audit unavailable'); },
  });
  const out = await h.router.route({ requestId: 'r1', toolName: 'bash', args: { command: 'npm install' } }, 's1');
  expect(out).toMatchObject({ status: 'denied', error: { code: 'AUDIT_FAILED' } });
  expect(h.execute).not.toHaveBeenCalled();
  expect(h.auditEvents.some((e) => e.action === 'action.approved')).toBe(false);
});

it('rejects trust-dir when adding the directory fails and never writes action.approved', async () => {
  const h = harness({
    approval: { choice: 'trust-dir', proposalId: 'p1' },
    trustDir: { ok: false, code: 'HIGH_RISK_ROOT', message: '高危目录不能加入信任目录' },
  });
  const out = await h.router.route({ requestId: 'r1', toolName: 'write', args: { path: 'C:/outside/a.txt', content: 'x' } }, 's1');
  expect(out).toMatchObject({ status: 'denied', error: { code: 'TRUST_DIR_REJECTED' } });
  expect(h.auditEvents.some((e) => e.action === 'action.approved')).toBe(false);
});

it('rolls back a newly trusted directory when the approval audit fails', async () => {
  const rollback = vi.fn(async () => undefined);
  const h = harness({
    approval: { choice: 'trust-dir', proposalId: 'p1' },
    trustDir: { ok: true, rollback },
    onAudit: (event) => { if (event.action === 'action.approved') throw new Error('audit down'); },
  });
  const out = await h.router.route({ requestId: 'r1', toolName: 'write', args: { path: 'C:/outside/a.txt', content: 'x' } }, 's1');
  expect(out).toMatchObject({ status: 'denied', error: { code: 'AUDIT_FAILED' } });
  expect(rollback).toHaveBeenCalledTimes(1);
  expect(h.execute).not.toHaveBeenCalled();
});

it('remembers ordinary shell for the session but never git or high-risk shell', async () => {
  const h = harness({ approval: { choice: 'session', proposalId: 'p1' } });
  await h.router.route({ requestId: 'r1', toolName: 'bash', args: { command: 'npm install' } }, 's1');
  expect(h.requestApproval).toHaveBeenCalledTimes(1);
  await h.router.route({ requestId: 'r2', toolName: 'bash', args: { command: 'pnpm build' } }, 's1');
  expect(h.requestApproval).toHaveBeenCalledTimes(1);
  await h.router.route({ requestId: 'r3', toolName: 'bash', args: { command: 'git status --porcelain=v1' } }, 's1');
  expect(h.requestApproval).toHaveBeenCalledTimes(2);
  await h.router.route({ requestId: 'r4', toolName: 'bash', args: { command: 'npm install' } }, 's1');
  expect(h.requestApproval).toHaveBeenCalledTimes(2);
});

it('asks a high-risk shell command strongly and does not remember it', async () => {
  const h = harness({ approval: { choice: 'once', proposalId: 'p1' } });
  const out = await h.router.route({ requestId: 'r1', toolName: 'bash', args: { command: 'git push origin main' } }, 's1');
  expect(out.status).toBe('executed');
  expect(h.requestApproval.mock.calls[0][2]).toMatchObject({
    decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk',
  });
  await h.router.route({ requestId: 'r2', toolName: 'bash', args: { command: 'git push origin main' } }, 's1');
  expect(h.requestApproval).toHaveBeenCalledTimes(2);
});

it('denies catastrophic shell and passes approvedHighRisk to the executor for high-risk writes', async () => {
  const h = harness();
  const catastrophic = ['rm', '-rf', '/'].join(' ');
  const denied = await h.router.route({ requestId: 'r1', toolName: 'bash', args: { command: catastrophic } }, 's1');
  expect(denied.status).toBe('denied');
  const out = await h.router.route({ requestId: 'r2', toolName: 'write', args: { path: 'C:/ws/.env', content: 'x' } }, 's1');
  expect(out.status).toBe('executed');
  expect(h.execute.mock.calls[0][2]).toMatchObject({ approvedHighRisk: true, actionId: expect.any(String) });
});

it('writes shell audit metadata without the command text', async () => {
  const h = harness();
  await h.router.route({ requestId: 'r1', toolName: 'bash', args: { command: 'node --version' } }, 's1');
  const summary = h.auditEvents.find((e) => e.action === 'action.allowed')?.payloadSummary as string;
  expect(summary).not.toContain('node --version');
  expect(JSON.parse(summary)).toMatchObject({ commandLength: 14, cwdKey: expect.any(String) });
});
```

删除 `auto_review mode` 整个 describe、旧 reviewer/circuit breaker 用例、`ShellGrantStore`/`task` scope 用例、`declarative workspace boundary (strict)` 旧期望（或改写为 P0-A1/A3 期望：external read allow / external write ask）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run apps/desktop/test/runtime-action-router.test.ts`
Expected: FAIL（旧 router 仍要求 reviewer/shellGrants，无 memory/auth，external write ask 不匹配）。

- [ ] **Step 3: 实现 router 新选项与流程**

删除 `reviewer-policy.js`/`shell-grant-store.js` 导入、`reviewerDenials`/`deniedFingerprints`/`evidenceByTask`/`recordEvidence`/`buildReviewInput`/`reviewShell` 及 `options.reviewShell` 相关分支。新增导入：

```ts
import type { ExecutionAuthorization } from '@sparkii/approval';
import type { SessionApprovalMemory } from './approval-memory.js';

export type ApprovalResolution =
  | { choice: 'deny' }
  | { choice: 'once' | 'session' | 'trust-dir'; proposalId: string };

export interface RuntimeActionRouterOptions {
  lifecycle: TaskLifecycle;
  normalizer: ActionNormalizer;
  profilePolicyOf(profileId: string): PlatformProfilePolicy;
  platformReady(action: SecurityAction): boolean;
  execute(action: SecurityAction, grant: TaskGrant, auth: ExecutionAuthorization): Promise<{ result?: unknown }>;
  requestApproval(action: SecurityAction, grant: TaskGrant, outcome: PolicyOutcome): Promise<ApprovalResolution>;
  approvalMemory: SessionApprovalMemory;
  trustDirectory?(
    action: SecurityAction,
    grant: TaskGrant,
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
  revalidate(action: SecurityAction, grant: TaskGrant): Promise<boolean>;
  validateApproval(action: SecurityAction, approval: ApprovalResolution): SecurityAction | null;
  audit: AuditSink;
  actor?: () => string;
  now?: () => number;
  platformName?: string;
  sandboxVersion?: string;
  hardDenyPolicyVersion?: string;
  allowShellExecution?: boolean;
}
```

`auditDecision` 摘要：

```ts
  const auditDecision = async (
    action: SecurityAction,
    event: string,
    detail: string,
    ruleId: string,
    decision?: string,
  ): Promise<void> => {
    const payloadSummary = action.shellMeta
      ? JSON.stringify({ ruleId, reason: detail, ...action.shellMeta })
      : detail;
    await options.audit.append({
      actor: actor(), action: event, resource: action.toolName,
      payloadSummary, sessionId: action.sessionId, taskId: action.taskId,
      actionId: action.id, ruleId, capability: action.capability,
      payloadHash: action.payloadHash, platform: options.platformName,
      sandboxVersion: options.sandboxVersion,
      ...(decision ? { decision } : {}),
    });
  };
```

`settleApproval` 与 `askUser` 替换为（删除旧 `task` 分支与 reviewer riskOverride 逻辑）：

```ts
  const settleApproval = async (
    requestId: string,
    action: SecurityAction,
    grant: TaskGrant,
    approval: ApprovalResolution,
    outcome: PolicyOutcome,
    assertTask: AssertTask,
  ): Promise<{ deniedResult: ActionExecutionResult } | { outcome: PolicyOutcome; approval: ApprovalResolution }> => {
    try { assertTask(); } catch {
      await auditDenial(action, 'action.denied', 'task grant revoked before approval settlement', 'task-grant.revoked', 'denied');
      return { deniedResult: denied(requestId, outcome, 'TASK_REVOKED', 'Task grant is no longer active') };
    }
    if (approval.choice === 'deny') {
      await auditDenial(action, 'action.denied', 'user denied', 'user.denied', 'denied');
      return { deniedResult: denied(requestId, outcome, 'USER_DENIED', 'Capability request was denied') };
    }
    const highRisk = outcome.risk === 'high-risk';
    if (approval.choice === 'session') {
      const eligible = !highRisk
        && (outcome.memoryEligible === 'session-shell' || outcome.memoryEligible === 'session-tool');
      if (!eligible) {
        await auditDenial(action, 'action.denied', 'session scope is not valid for this action', 'approval.invalid-scope', 'denied');
        return { deniedResult: denied(requestId, outcome, 'INVALID_APPROVAL_SCOPE', 'Session scope is not valid for this action') };
      }
    }
    let rollbackTrustDir: (() => Promise<void>) | undefined;
    if (approval.choice === 'trust-dir') {
      if (highRisk || outcome.ruleId !== 'platform.external-write' || !options.trustDirectory) {
        await auditDenial(action, 'action.denied', 'trust-dir scope is not valid for this action', 'approval.invalid-scope', 'denied');
        return { deniedResult: denied(requestId, outcome, 'INVALID_APPROVAL_SCOPE', 'Trust directory scope is not valid for this action') };
      }
      const trusted = await options.trustDirectory(action, grant);
      if (!trusted.ok) {
        await auditDenial(action, 'action.denied', trusted.message, trusted.code, 'denied');
        return { deniedResult: denied(requestId, outcome, 'TRUST_DIR_REJECTED', trusted.message) };
      }
      rollbackTrustDir = trusted.rollback;
    }
    // 只有 scope 校验与信任目录变更全部成功后才写 action.approved；
    // 审计失败 fail closed（不执行）并回滚本次新加的信任目录；会话记忆在两项审计都成功后才授予（不 clearSession 误伤旧记忆）。
    try {
      await auditDecision(action, 'action.approved', `${outcome.ruleId}: approved`, outcome.ruleId, 'approved');
      if (approval.choice === 'session') {
        await auditDecision(action, 'approval.session-granted', `${outcome.ruleId}: session grant`, 'approval.session-granted', 'approved');
      }
    } catch (error) {
      await rollbackTrustDir?.().catch(() => undefined);
      await auditDenial(action, 'action.denied',
        `approval audit failed: ${error instanceof Error ? error.message : String(error)}`,
        'approval.audit-failed', 'denied');
      return { deniedResult: denied(requestId, outcome, 'AUDIT_FAILED', 'Approval decision could not be audited') };
    }
    if (approval.choice === 'session') {
      if (outcome.memoryEligible === 'session-shell') {
        options.approvalMemory.grantShell(action.sessionId);
      } else {
        const resourceKey = action.resources[0]?.value ?? '';
        options.approvalMemory.grantTool(action.sessionId, action.toolName, resourceKey);
      }
    }
    return {
      outcome: {
        decision: 'allow',
        ruleId: 'user.approved',
        reason: '用户已批准',
        ...(outcome.risk ? { risk: outcome.risk } : {}),
        memoryEligible: null,
      },
      approval,
    };
  };

  const askUser = async (
    requestId: string,
    action: SecurityAction,
    grant: TaskGrant,
    outcome: PolicyOutcome,
    assertTask: AssertTask,
  ): Promise<ApprovalSettlement> => {
    try { assertTask(); } catch {
      await auditDenial(action, 'action.denied', 'task grant revoked before human approval', 'task-grant.revoked', 'denied');
      return { deniedResult: denied(requestId, outcome, 'TASK_REVOKED', 'Task grant is no longer active') };
    }
    if (grant.unattended) {
      await auditDenial(action, 'action.denied', 'human approval is unavailable for an unattended task', 'human-approval.unavailable', 'denied');
      return { deniedResult: denied(requestId, outcome, 'HUMAN_APPROVAL_UNAVAILABLE', 'Human approval is unavailable for an unattended task') };
    }
    let approval: ApprovalResolution;
    try {
      approval = await options.requestApproval(action, grant, outcome);
    } catch (error) {
      await auditDenial(action, 'action.denied', `approval request failed: ${error instanceof Error ? error.message : String(error)}`, 'approval.failed', 'denied');
      return { deniedResult: denied(requestId, outcome, 'APPROVAL_FAILED', error instanceof Error ? error.message : String(error)) };
    }
    // action.approved 由 settleApproval 在 scope/信任目录校验全部成功后用 auditDecision 写入。
    const settled = await settleApproval(requestId, action, grant, approval, outcome, assertTask);
    return settled;
  };
```

`route()` 中 ask 分支替换为：

```ts
      let approval: ApprovalResolution | undefined;
      if (outcome.decision === 'ask') {
        // 9. 审批记忆：仅非高危、非 requireApproval 的 ask 按会话记忆 allow
        const memoryEligible = outcome.memoryEligible;
        if (
          outcome.risk !== 'high-risk'
          && memoryEligible !== null
          && memoryEligible !== undefined
          && (memoryEligible === 'session-shell'
            ? options.approvalMemory.allowsShell(action.sessionId)
            : options.approvalMemory.allowsTool(action.sessionId, action.toolName, action.resources[0]?.value ?? ''))
        ) {
          outcome = {
            decision: 'allow',
            ruleId: memoryEligible === 'session-shell' ? 'session-memory.shell' : 'session-memory.tool',
            reason: '本会话已允许此类操作',
          };
        } else {
          await auditDecision(action, 'action.ask', `${outcome.ruleId}: ${outcome.reason}`, outcome.ruleId);
          const settled = await askUser(request.requestId, action, grant, outcome, assertTask);
          if (settled.deniedResult) return settled.deniedResult;
          outcome = settled.outcome!;
          approval = settled.approval;
        }
      }
```

执行阶段构造 Main-only auth 并传给 executor：

```ts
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
```

同时删除 `clearTask` 中的 `evidenceByTask`/`deniedFingerprints`/`reviewerDenials` 字段与 `clearTask` 方法（`ipc.ts` 调用在 Task 12 删除）。`allowShellExecution` 检查保留。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run apps/desktop/test/runtime-action-router.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/runtime-action-router.ts apps/desktop/test/runtime-action-router.test.ts
git commit -m "refactor(security): route approvals through session memory and execution authorization"
```

---

## Task 10: `Proposal` 新字段 + `DEFAULT_APPROVAL_TIMEOUT_MS` + `gate.ts` 去 payload 摘要

**Files:**
- Modify: `packages/approval/src/proposal.ts:1-68`
- Modify: `packages/approval/src/gate.ts:1-89`
- Test: `packages/approval/test/proposal.test.ts`
- Test: `packages/approval/test/gate.test.ts`

**Interfaces:**
- Consumes: `HighRiskReason`（Task 1）。
- Produces:
  - `const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000`
  - `Proposal` 与 `ProposalRequest` 新增：`timeoutMs?: number; capability?: string; resourceKind?: string; memoryEligible?: 'session-shell' | 'session-tool' | null; highRiskCategory?: HighRiskReason; parentProposalId?: string; parentActionId?: string`
  - `createProposal` 复制上述字段；`ApprovalGate.submit` 在未传 `timeoutMs` 时用 `this.profileOf(profileId).policy.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS` 填充，并把 `proposal.created` 的 `payloadSummary` 固定为 `JSON.stringify({ toolName: p.toolName, target: p.targetSystem })`。
  - `ApprovalInbox.isPendingProposal` 不改字段要求（新字段全部可选）。

- [ ] **Step 1: 写失败测试**

在 `packages/approval/test/proposal.test.ts` 新增：

```ts
import { DEFAULT_APPROVAL_TIMEOUT_MS, createProposal, hashPayload } from '../src/proposal.js';

it('copies P0 proposal metadata and parent links', () => {
  const p = createProposal({
    requestId: 'r1', toolName: 'write', targetSystem: 'platform:fs.write', summary: 'write',
    payload: { path: 'a.txt' }, risk: 'write', executionMode: 'caller',
    capability: 'fs.write', resourceKind: 'path', memoryEligible: null,
    highRiskCategory: 'credentials', parentProposalId: 'p-parent', parentActionId: 'a-parent',
    timeoutMs: 60_000,
  }, { profileId: 'general', sessionId: 's1' });
  expect(p).toMatchObject({
    capability: 'fs.write',
    resourceKind: 'path',
    memoryEligible: null,
    highRiskCategory: 'credentials',
    parentProposalId: 'p-parent',
    parentActionId: 'a-parent',
    timeoutMs: 60_000,
  });
  expect(DEFAULT_APPROVAL_TIMEOUT_MS).toBe(300_000);
  expect(hashPayload(p.payload)).toBe(p.payloadHash);
});
```

在 `packages/approval/test/gate.test.ts` 新增：

```ts
it('never writes payload text into proposal.created and fills timeoutMs from the profile policy', async () => {
  const appended: Array<Record<string, unknown>> = [];
  const audit = { append: async (e: Record<string, unknown>) => { appended.push(e); } } as never;
  const gate = new ApprovalGate({ audit });
  gate.configureProfile('general', { policy: { requireApproval: [], timeoutMs: 300_000 }, rbac } as never);
  const p = await gate.submit({
    requestId: 'r1', toolName: 'bash', targetSystem: 'platform:process.exec', summary: 'shell',
    payload: { command: 'echo SECRET_TOKEN_VALUE' }, risk: 'write', executionMode: 'caller',
  }, { profileId: 'general', sessionId: 's1', actor: 'u1' });
  expect(p.timeoutMs).toBe(300_000);
  const created = appended.find((e) => e.action === 'proposal.created')!;
  expect(created.payloadSummary).toBe(JSON.stringify({ toolName: 'bash', target: 'platform:process.exec' }));
  expect(String(created.payloadSummary)).not.toContain('SECRET_TOKEN_VALUE');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/approval/test/proposal.test.ts packages/approval/test/gate.test.ts`
Expected: FAIL（字段缺失，`timeoutMs` 未填，payloadSummary 含命令）。

- [ ] **Step 3: 实现字段与 `proposal.created` 元数据**

`packages/approval/src/proposal.ts`：

```ts
import type { HighRiskReason } from './security/types.js';

export const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000;

export interface ProposalRequest {
  toolName: string; targetSystem: string; summary: string;
  preview?: ApprovalPreview; payload: unknown; risk: SideEffect;
  executionMode?: 'proposal' | 'caller';
  timeoutMs?: number;
  capability?: string;
  resourceKind?: string;
  memoryEligible?: 'session-shell' | 'session-tool' | null;
  highRiskCategory?: HighRiskReason;
  parentProposalId?: string;
  parentActionId?: string;
}

export interface Proposal {
  id: string; requestId: string; profileId: string; sessionId: string;
  taskId?: string;
  toolName: string; targetSystem: string; summary: string;
  preview?: ApprovalPreview;
  payloadHash: string; payload: unknown; risk: SideEffect;
  executionMode: 'proposal' | 'caller';
  status: ProposalStatus; createdAt: number;
  decidedAt?: number; decisionBy?: string; decisionNote?: string;
  execution?: { ok: boolean; result?: unknown; error?: string };
  privacyRedacted?: boolean;
  timeoutMs?: number;
  capability?: string;
  resourceKind?: string;
  memoryEligible?: 'session-shell' | 'session-tool' | null;
  highRiskCategory?: HighRiskReason;
  parentProposalId?: string;
  parentActionId?: string;
}

export function createProposal(
  req: ProposalSubmission,
  meta: { profileId: string; sessionId: string; taskId?: string },
): Proposal {
  return {
    id: randomUUID(), requestId: req.requestId, ...meta,
    toolName: req.toolName, targetSystem: req.targetSystem,
    summary: req.summary, payloadHash: hashPayload(req.payload), payload: req.payload,
    risk: req.risk, executionMode: req.executionMode ?? 'proposal',
    status: 'pending', createdAt: Date.now(),
    ...(req.preview !== undefined ? { preview: req.preview } : {}),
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

`packages/approval/src/gate.ts`：导入 `DEFAULT_APPROVAL_TIMEOUT_MS`，删除 `summarizePayload` 导入；`submit()` 中：

```ts
    const p = createProposal(safeReq.value as ProposalSubmission, {
      profileId: safeMetaValue.profileId,
      sessionId: safeMetaValue.sessionId,
      taskId: safeMetaValue.taskId,
    });
    if (p.timeoutMs === undefined) {
      let policyTimeout: number | undefined;
      try {
        policyTimeout = this.profileOf(p.profileId).policy.timeoutMs;
      } catch {
        policyTimeout = undefined;
      }
      p.timeoutMs = policyTimeout ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    }
    if (safeReq.redacted || safeMeta.redacted) p.privacyRedacted = true;
    this.proposals.set(p.id, p);
    await this.opts.audit.append({
      actor: meta.actor,
      action: 'proposal.created',
      resource: p.toolName,
      payloadSummary: JSON.stringify({ toolName: p.toolName, target: p.targetSystem }),
      sessionId: p.sessionId,
    });
```

（清单外的 `proposal.approved/denied/expired/cancelled` 保持元数据。P1 才做存量迁移/表字段；P0 不改 schema。）

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run packages/approval/test/proposal.test.ts packages/approval/test/gate.test.ts packages/approval/test/gate-multiprofile.test.ts packages/approval/test/invariants.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/approval/src/proposal.ts packages/approval/src/gate.ts packages/approval/test/proposal.test.ts packages/approval/test/gate.test.ts
git commit -m "feat(approval): add proposal timeout metadata and drop payload summary from gate audit"
```

---

## Task 11: 信任目录存储 `TrustedDirStore` + settings 字段 + IPC + 审计

**Files:**
- Modify: `apps/desktop/electron/main/settings.ts:8-28`
- Create: `apps/desktop/electron/main/security/trusted-dirs.ts`
- Modify: `apps/desktop/electron/main/ipc.ts:5039-5075`（`sparkii:saveSettings` 保留字段）+ 新增三个 IPC handler
- Test: `apps/desktop/test/trusted-dirs.test.ts`
- Test: `apps/desktop/test/settings-store.test.ts`（新增信任目录写穿与 saveSettings 保留用例）

**Interfaces:**
- Consumes: `ProtectedRoot`/`resolveProtectedRootRiskClass`（Task 1）；`WorkspacePathProbe`；`loadSettings`/`updateSettings`。
- Produces:
  - `interface ApprovalTrustedDir { path: string; addedAt: number; source: 'settings' | 'approval-card' }`（`settings.ts` 导出，`AppSettings.approvalTrustedDirs?: ApprovalTrustedDir[]`）
  - `interface TrustedDirStore { init(): Promise<void>; list(): ApprovalTrustedDir[]; paths(): string[]; add(rawPath: string, source: ApprovalTrustedDir['source'], opts?: { workspaceRoot?: string }): Promise<{ ok: true; entry: ApprovalTrustedDir } | { ok: false; error: { code: string; message: string } }>; remove(path: string): Promise<{ ok: boolean }> }`
  - `createTrustedDirStore(opts: { dataDir: string; probe: WorkspacePathProbe; protectedRoots: ProtectedRoot[]; audit?: AuditSink; actor?: () => string }): TrustedDirStore`
  - IPC：`sparkii:listTrustedDirs` / `sparkii:addTrustedDir(path)` / `sparkii:removeTrustedDir(path)`；`sparkii:saveSettings` 不得覆盖 `approvalTrustedDirs`。

- [ ] **Step 1: 写失败测试 `apps/desktop/test/trusted-dirs.test.ts`**

```ts
import { mkdtempSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProtectedRoot, WorkspacePathProbe } from '@sparkii/approval';
import { createTrustedDirStore } from '../electron/main/security/trusted-dirs.js';

const key = (v: string) => v.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const existing = new Set<string>();
function probe(): WorkspacePathProbe {
  return {
    inspect: async (target) => ({
      displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
      nearestExistingAncestor: target,
      isDirectory: existing.has(key(target)),
      isReparsePoint: false,
      exists: existing.has(key(target)),
    }),
    isSameOrDescendant: async (root, target) => {
      const r = key(root); const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (a, b) => key(a) === key(b),
  };
}

const roots: ProtectedRoot[] = [
  { path: 'C:/Users/me', policy: 'boundary', riskClass: 'deny' },
  { path: 'C:/Windows', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'system' },
  { path: 'C:/Users/me/.ssh', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'credentials' },
];

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sparkii-trusted-'));
  existing.add('c:/projects/proj');
  existing.add('c:/windows');
  existing.add('c:/users/me/.ssh');
  const events: Array<Record<string, unknown>> = [];
  const store = createTrustedDirStore({
    dataDir, probe: probe(), protectedRoots: roots,
    audit: { append: async (e) => { events.push(e); } },
    actor: () => 'u1',
  });
  await store.init();
  return { dataDir, store, events };
}

describe('TrustedDirStore', () => {
  it('adds a normal directory, persists it, audits and lists it immediately', async () => {
    const { store, events, dataDir } = await setup();
    const added = await store.add('C:/projects/proj', 'settings');
    expect(added.ok).toBe(true);
    expect(store.paths()).toEqual(['C:/projects/proj']);
    expect(readFileSync(join(dataDir, 'settings.json'), 'utf8')).toContain('C:/projects/proj');
    expect(events.at(-1)).toMatchObject({ action: 'trust-dir.added', resource: 'C:/projects/proj' });
  });

  it('rejects roots, home root, high-risk dirs, workspace roots/parents, missing and non-directory targets', async () => {
    const { store } = await setup();
    for (const bad of ['C:/', '/', 'C:/Users/me', 'C:/Windows', 'C:/Users/me/.ssh', 'C:/projects/not-exist']) {
      const result = await store.add(bad, 'settings');
      expect(result.ok, bad).toBe(false);
    }
    existing.add('c:/ws');
    const ws = await store.add('C:/ws', 'settings', { workspaceRoot: 'C:/ws' });
    expect(ws.ok).toBe(false);
    existing.add('c:/parent');
    existing.add('c:/parent/ws');
    const parent = await store.add('C:/parent', 'settings', { workspaceRoot: 'C:/parent/ws' });
    expect(parent.ok).toBe(false);
  });

  it('removes a trusted dir immediately, persists and audits', async () => {
    const { store, events } = await setup();
    await store.add('C:/projects/proj', 'settings');
    expect(await store.remove('C:/projects/proj')).toEqual({ ok: true });
    expect(store.paths()).toEqual([]);
    expect(events.at(-1)).toMatchObject({ action: 'trust-dir.removed', resource: 'C:/projects/proj' });
  });

  it('reloads persisted entries on a new store instance', async () => {
    const { store, dataDir } = await setup();
    await store.add('C:/projects/proj', 'approval-card');
    const next = createTrustedDirStore({ dataDir, probe: probe(), protectedRoots: roots });
    await next.init();
    expect(next.list()).toMatchObject([{ path: 'C:/projects/proj', source: 'approval-card' }]);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run apps/desktop/test/trusted-dirs.test.ts`
Expected: FAIL（模块/字段不存在）。

- [ ] **Step 3: 实现 settings 字段与 `trusted-dirs.ts`**

`settings.ts`：

```ts
export interface ApprovalTrustedDir {
  path: string;
  addedAt: number;
  source: 'settings' | 'approval-card';
}

export interface AppSettings {
  // ...现有字段保留（approvalTimeoutMs/permissionModes 在 Task 16 删除）...
  approvalTrustedDirs?: ApprovalTrustedDir[];
}
```

`trusted-dirs.ts`：

```ts
import type { ProtectedRoot, WorkspacePathProbe } from '@sparkii/approval';
import { isAbsolutePath, resolvePath, resolveProtectedRootRiskClass } from '@sparkii/approval';
import { dirname } from 'node:path';
import { loadSettings, updateSettings, type ApprovalTrustedDir } from '../settings.js';

export interface TrustedDirAuditSink {
  append(event: {
    actor: string;
    action: string;
    resource?: string;
    payloadSummary?: string;
    ruleId?: string;
    decision?: string;
  }): Promise<unknown>;
}

export interface TrustedDirStore {
  init(): Promise<void>;
  list(): ApprovalTrustedDir[];
  paths(): string[];
  add(
    rawPath: string,
    source: ApprovalTrustedDir['source'],
    opts?: { workspaceRoot?: string },
  ): Promise<
    | { ok: true; entry: ApprovalTrustedDir }
    | { ok: false; error: { code: string; message: string } }
  >;
  remove(path: string): Promise<{ ok: boolean }>;
}

function key(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isRootPath(value: string): boolean {
  return /^[a-z]:\/?$/i.test(value) || value === '/' || value === '\\';
}

export function createTrustedDirStore(opts: {
  dataDir: string;
  probe: WorkspacePathProbe;
  protectedRoots: ProtectedRoot[];
  audit?: TrustedDirAuditSink;
  actor?: () => string;
}): TrustedDirStore {
  let entries: ApprovalTrustedDir[] = [];
  const actor = opts.actor ?? (() => 'agent');

  const persist = async (next: ApprovalTrustedDir[]): Promise<void> => {
    await updateSettings(opts.dataDir, (prev) => ({ ...prev, approvalTrustedDirs: next }));
  };

  return {
    async init() {
      const settings = await loadSettings(opts.dataDir);
      const seen = new Set<string>();
      entries = [];
      for (const raw of settings.approvalTrustedDirs ?? []) {
        if (!raw || typeof raw.path !== 'string' || !raw.path.trim()) continue;
        if (raw.source !== 'settings' && raw.source !== 'approval-card') continue;
        const k = key(raw.path);
        if (seen.has(k)) continue;
        seen.add(k);
        entries.push({
          path: raw.path,
          addedAt: Number.isFinite(raw.addedAt) ? raw.addedAt : Date.now(),
          source: raw.source,
        });
      }
    },
    list: () => entries.map((entry) => ({ ...entry })),
    paths: () => entries.map((entry) => entry.path),
    async add(rawPath, source, addOpts) {
      const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
      if (!trimmed) {
        return { ok: false, error: { code: 'INVALID_PATH', message: '路径不能为空' } };
      }
      let inspected;
      try {
        inspected = await opts.probe.inspect(
          isAbsolutePath(trimmed) ? trimmed : resolvePath(addOpts?.workspaceRoot ?? 'C:/', trimmed),
        );
      } catch (error) {
        return { ok: false, error: { code: 'PROBE_FAILED', message: error instanceof Error ? error.message : String(error) } };
      }
      const canonical = inspected.canonicalPath;
      if (!inspected.exists || !inspected.isDirectory) {
        return { ok: false, error: { code: 'NOT_DIRECTORY', message: '信任目录必须是已存在的文件夹' } };
      }
      if (inspected.isReparsePoint || isRootPath(canonical)) {
        return { ok: false, error: { code: 'INVALID_TRUSTED_ROOT', message: '不能信任盘符根、文件系统根或 reparse 目录' } };
      }
      for (const root of opts.protectedRoots) {
        const riskClass = resolveProtectedRootRiskClass(root);
        if (riskClass === 'deny' && await opts.probe.isSameObject(root.path, canonical)) {
          return { ok: false, error: { code: 'PROTECTED_ROOT', message: '不能信任用户主目录根或盘符根' } };
        }
        if (
          riskClass === 'high-risk'
          && (
            await opts.probe.isSameObject(root.path, canonical)
            || await opts.probe.isSameOrDescendant(root.path, canonical)
          )
        ) {
          return { ok: false, error: { code: 'HIGH_RISK_ROOT', message: '高危目录不能加入信任目录' } };
        }
        if (
          riskClass === 'high-risk'
          && await opts.probe.isSameOrDescendant(canonical, root.path)
        ) {
          return { ok: false, error: { code: 'HIGH_RISK_ROOT', message: '信任目录不能包含高危目录' } };
        }
      }
      if (addOpts?.workspaceRoot && isAbsolutePath(addOpts.workspaceRoot)) {
        const ws = addOpts.workspaceRoot;
        if (key(canonical) === key(ws) || key(canonical) === key(dirname(ws))) {
          return { ok: false, error: { code: 'WORKSPACE_ROOT', message: '工作区根及其父目录不能加入信任目录' } };
        }
      }
      if (entries.some((entry) => key(entry.path) === key(canonical))) {
        return { ok: false, error: { code: 'ALREADY_TRUSTED', message: '该目录已在信任目录中' } };
      }
      const entry: ApprovalTrustedDir = { path: canonical, addedAt: Date.now(), source };
      const previous = entries;
      entries = [...entries, entry];
      try {
        await persist(entries);
        await opts.audit?.append({
          actor: actor(),
          action: 'trust-dir.added',
          resource: canonical,
          payloadSummary: JSON.stringify({ source }),
          ruleId: 'trust-dir.added',
          decision: 'allowed',
        });
      } catch (error) {
        entries = previous;
        await persist(previous).catch(() => undefined);
        return { ok: false, error: { code: 'PERSIST_FAILED', message: error instanceof Error ? error.message : String(error) } };
      }
      return { ok: true, entry };
    },
    async remove(path) {
      const targetKey = key(String(path ?? ''));
      const previous = entries;
      const next = entries.filter((entry) => key(entry.path) !== targetKey);
      if (next.length === previous.length) return { ok: false };
      entries = next;
      try {
        await persist(next);
        await opts.audit?.append({
          actor: actor(),
          action: 'trust-dir.removed',
          resource: path,
          ruleId: 'trust-dir.removed',
          decision: 'allowed',
        });
      } catch {
        entries = previous;
        await persist(previous).catch(() => undefined);
        return { ok: false };
      }
      return { ok: true };
    },
  };
}
```

`ipc.ts`：在 `requestExportReport` 等 handler 附近新增：

```ts
  ipcMain.handle('sparkii:listTrustedDirs', () => rt.security?.trustedDirs.list() ?? []);
  ipcMain.handle('sparkii:addTrustedDir', async (_e, rawPath: string) => {
    if (!rt.security) return { ok: false, error: { code: 'UNAVAILABLE', message: '平台安全层不可用' } };
    return rt.security.trustedDirs.add(String(rawPath ?? ''), 'settings');
  });
  ipcMain.handle('sparkii:removeTrustedDir', async (_e, path: string) => {
    if (!rt.security) return { ok: false };
    return rt.security.trustedDirs.remove(String(path ?? ''));
  });
```

`sparkii:saveSettings` 的 `updateSettings` 回调改为保留信任目录：

```ts
    await updateSettings(rt.dataDir, (prev) => ({
      ...prev,
      ...rest,
      approvalTrustedDirs: prev.approvalTrustedDirs,
      rag: prev.rag,
      sparkiionto: prev.sparkiionto,
      documentParse: prev.documentParse,
    }));
```

（`rt.security.trustedDirs` 字段在 Task 12 接入 `RuntimeSecurity`；若按任务顺序先提交本任务，可在 Task 12 一起编译通过；单测只测 `trusted-dirs.ts`。）

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run apps/desktop/test/trusted-dirs.test.ts`
Expected: PASS（`settings-store.test.ts` 在 Task 12 重新跑）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/settings.ts apps/desktop/electron/main/security/trusted-dirs.ts apps/desktop/electron/main/ipc.ts apps/desktop/test/trusted-dirs.test.ts
git commit -m "feat(security): add persisted trusted directories with audit"
```

---

## Task 12: IPC / Runtime 接线 + 覆盖预览 + preload 类型 + P0 验收端到端测试

**Files:**
- Create: `apps/desktop/electron/main/security/approval-preview.ts`
- Modify: `apps/desktop/electron/main/runtime.ts:30-58,127-149,395-445,470-495`
- Modify: `apps/desktop/electron/main/ipc.ts:100-140,540-760,900-980,2745-2785,3680-3695,4688,4779-4990`
- Modify: `apps/desktop/electron/preload/api-types.ts:714-716,854-872`、`apps/desktop/electron/preload/api.ts:36-40,118-124`
- Test: `apps/desktop/test/approval-preview.test.ts`
- Test: `apps/desktop/test/approval-p0-acceptance.test.ts`
- Test: `apps/desktop/test/preload-api.test.ts`、`apps/desktop/test/ipc.test.ts`（受影响 mock/断言）

**Interfaces:**
- Consumes: Task 1–11 全部接口。
- Produces:
  - `async function buildApprovalPreview(action: SecurityAction): Promise<string[]>`（旧文件摘要/前 20 行、其他智能体/项目提示）
  - `RuntimeSecurity.trustedDirs: TrustedDirStore`、`RuntimeSecurity.approvalMemory: SessionApprovalMemory`；删除 `shellGrants`/`reviewer`/`reviewerModel`/`reviewerPolicyVersion`。
  - IPC `requestApproval` 构造 proposal 时带 `capability`、`resourceKind`、`memoryEligible`、`highRiskCategory`、`timeoutMs`（由 gate 填），preview 用 `buildApprovalPreview`；`decideApproval` 的 `approvalScope?: 'once' | 'session' | 'trust-dir'`。
  - preload：`listTrustedDirs(): Promise<TrustedDirView[]>`、`addTrustedDir(path): Promise<{ok:true;entry:TrustedDirView}|{ok:false;error:{code:string;message:string}}>`、`removeTrustedDir(path): Promise<{ok:boolean}>`、`decideApproval(..., approvalScope?: 'once' | 'session' | 'trust-dir')`。

- [ ] **Step 1: 写失败测试 `approval-preview.test.ts` 与 `approval-p0-acceptance.test.ts`**

`apps/desktop/test/approval-preview.test.ts`：

```ts
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SecurityAction } from '@sparkii/approval';
import { buildApprovalPreview } from '../electron/main/security/approval-preview.js';

function action(path: string, extra: Partial<SecurityAction> = {}): SecurityAction {
  return {
    id: 'a1', subjectId: 'u1', taskId: 't1', sessionId: 's1', agentId: 'general', profileId: 'general',
    toolName: 'write', capability: 'fs.write', approvalClass: 'auto',
    resources: [{ kind: 'path', value: path, scope: 'external' }],
    payload: {}, payloadHash: 'h', risk: 'write', reason: 'write', ...extra,
  };
}

describe('buildApprovalPreview', () => {
  it('shows size, sha256 and first 20 lines for an existing overwrite target', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-preview-'));
    const target = join(dir, 'old.txt');
    writeFileSync(target, Array.from({ length: 25 }, (_, i) => `line-${i + 1}`).join('\n'));
    const lines = await buildApprovalPreview(action(target));
    expect(lines.join('\n')).toContain('sha256:');
    expect(lines.join('\n')).toContain('line-1');
    expect(lines.join('\n')).toContain('line-20');
    expect(lines.join('\n')).not.toContain('line-21');
  });

  it('marks a missing target as a new file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sparkii-preview-'));
    const lines = await buildApprovalPreview(action(join(dir, 'new.txt')));
    expect(lines.join('\n')).toContain('目标尚不存在');
  });

  it('adds the other-agent / other-project hint for another Sparkii workspace path, including trusted scope', async () => {
    const lines = await buildApprovalPreview(action('C:/Users/me/Documents/Sparkii/workspaces/other-agent/proj-a/a.txt', { agentId: 'general' }));
    expect(lines.join('\n')).toContain('可能影响其他智能体 other-agent 的项目 proj-a');
    const projectLines = await buildApprovalPreview(action('C:/Users/me/Documents/Sparkii/workspaces/general/proj-b/a.txt', { agentId: 'general' }));
    expect(projectLines.join('\n')).toContain('可能影响项目 proj-b');
    const trustedLines = await buildApprovalPreview(action(
      'C:\\Users\\me\\Documents\\Sparkii\\workspaces\\other-agent\\proj-a\\a.txt',
      { agentId: 'general', resources: [{ kind: 'path', value: 'C:\\Users\\me\\Documents\\Sparkii\\workspaces\\other-agent\\proj-a\\a.txt', scope: 'trusted' }] },
    ));
    expect(trustedLines.join('\n')).toContain('可能影响其他智能体 other-agent');
  });
});
```

`apps/desktop/test/approval-p0-acceptance.test.ts`（真实临时磁盘 + 真实 normalizer/executor/router；不 mock 文件系统）：

```ts
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  TaskGrantRegistry,
  createSessionApprovalMemory,
  evaluatePolicy,
  type ProtectedRoot,
  type SecurityAction,
  type WorkspacePathProbe,
} from '@sparkii/approval';
import { createActionNormalizer, DEFAULT_TOOL_DESCRIPTORS } from '../electron/main/security/action-normalizer.js';
import { createWorkspaceExecutor } from '../electron/main/security/workspace-executor.js';
import { TaskLifecycle } from '../electron/main/security/task-lifecycle.js';
import { createRuntimeActionRouter } from '../electron/main/security/runtime-action-router.js';
import { createTrustedDirStore } from '../electron/main/security/trusted-dirs.js';
import { buildApprovalPreview } from '../electron/main/security/approval-preview.js';

const key = (v: string) => v.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
function probe(): WorkspacePathProbe {
  return {
    inspect: async (target) => ({
      displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
      nearestExistingAncestor: target, isDirectory: existsSync(target) && !target.endsWith('.txt'),
      isReparsePoint: false, exists: existsSync(target),
      ...(existsSync(target) ? { linkCount: lstatSync(target).nlink } : {}),
    }),
    isSameOrDescendant: async (root, target) => {
      const r = key(root); const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (a, b) => key(a) === key(b),
  };
}

async function world(
  approval: { choice: 'once' | 'deny' | 'session' | 'trust-dir' } = { choice: 'once' },
  opts: { backupDataDir?: string } = {},
) {
  const base = mkdtempSync(join(tmpdir(), 'sparkii-p0-'));
  const workspace = join(base, 'ws');
  const scratch = join(base, 'data', 'tasks', 't1', 'scratch');
  const dataDir = join(base, 'data');
  const trustedDir = join(base, 'trusted');
  const externalDir = join(base, 'outside');
  const winDir = join(base, 'win');
  const homeDir = join(base, 'home');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  mkdirSync(trustedDir, { recursive: true });
  mkdirSync(externalDir, { recursive: true });
  mkdirSync(winDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  // 注意：这里的 roots 是手工注入的测试 roots，不等同于真实 windowsProtectedRoots；
  // 真实环境 %TEMP% 位于 LocalAppData 下，按 spec §2.2 会被 Task 2 的 localAppData 根标为 high-risk；
  // 生产由 runtime 注入真实 roots，本验收测试只验证注入 roots 下的分类/执行/审批行为。
  const roots: ProtectedRoot[] = [
    { path: dataDir, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
    { path: winDir, policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'system' },
    { path: homeDir, policy: 'boundary', riskClass: 'deny' },
    { path: join(homeDir, '.ssh'), policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'credentials' },
  ];
  const settingsProbe = probe();
  const trustedDirs = createTrustedDirStore({ dataDir: join(base, 'settings'), probe: settingsProbe, protectedRoots: roots });
  await trustedDirs.init();
  const normalizer = createActionNormalizer({
    descriptors: DEFAULT_TOOL_DESCRIPTORS, protectedRoots: roots, probe: settingsProbe,
    trustedDirs: () => trustedDirs.paths(),
  });
  const executor = createWorkspaceExecutor({
    probe: settingsProbe,
    dataDir: opts.backupDataDir ?? join(base, 'data'),
    trustedDirs: () => trustedDirs.paths(),
  });
  const grant = {
    taskId: 't1', sessionId: 's1', agentId: 'general', profileId: 'general', actorId: 'u1',
    unattended: false, planMode: 'execute' as const, permissionMode: 'ask' as const,
    workspaceRoot: workspace, workspaceIdentity: `object:${key(workspace)}`, inputRoots: [],
    scratchRoot: scratch, networkDomains: [], externalCapabilities: [], createdAt: 1, expiresAt: Date.now() + 60_000,
  };
  const registry = new TaskGrantRegistry();
  const lifecycle = new TaskLifecycle(registry);
  await lifecycle.start(async () => grant, () => {}, undefined, 's1');
  const asks: Array<{ action: SecurityAction; outcome: ReturnType<typeof evaluatePolicy>; preview: string[] }> = [];
  const executed: SecurityAction[] = [];
  const router = createRuntimeActionRouter({
    allowShellExecution: true, lifecycle, normalizer,
    profilePolicyOf: () => ({
      defaultPermissionMode: 'ask',
      allowedPermissionModes: ['ask'],
      requireApproval: [],
      timeoutMs: 300_000,
    }),
    platformReady: () => true,
    execute: async (action, g, auth) => {
      executed.push(action);
      if (action.capability === 'fs.write') {
        return { result: await executor.execute(action, g, auth) };
      }
      const target = action.resources.find((r) => r.kind === 'path');
      const canonical = target?.value ?? '';
      // 真实读取文件内容，确保 P0-A1/A4/A18 的“读成功”不是只返回一个路径字符串；
      // 文件不存在时返回结构化结果而不是抛出 ENOENT 中断路由。
      try {
        const bytes = Buffer.byteLength(readFileSync(canonical, 'utf8'), 'utf8');
        return { result: { authorized: true, canonicalPath: canonical, bytes } };
      } catch {
        return { result: { authorized: true, canonicalPath: canonical, ok: false, code: 'ENOENT' } };
      }
    },
    requestApproval: async (action, _grant, outcome) => {
      asks.push({ action, outcome, preview: await buildApprovalPreview(action) });
      return approval.choice === 'deny'
        ? { choice: 'deny' as const }
        : { choice: approval.choice, proposalId: 'p-test' };
    },
    validateApproval: (action) => action,
    revalidate: async () => true,
    approvalMemory: createSessionApprovalMemory(),
    trustDirectory: async (action, g) => {
      const target = action.resources.find((r) => r.kind === 'path');
      if (!target) return { ok: false as const, code: 'NO_TARGET', message: 'no target' };
      return trustedDirs.add(dirname(target.value), 'approval-card', { workspaceRoot: g.workspaceRoot });
    },
    audit: { append: async () => undefined },
  });
  return { base, workspace, scratch, dataDir, trustedDir, externalDir, winDir, homeDir, roots, trustedDirs, normalizer, executor, grant, router, asks, executed };
}

const writeReq = (requestId: string, path: string, content = 'x') => ({
  requestId, toolName: 'write', args: { path, content },
});
const readReq = (requestId: string, path: string) => ({
  requestId, toolName: 'read', args: { path },
});

describe('P0 acceptance (real disk)', () => {
  it('P0-A1: external ordinary file read succeeds with 0 asks and real content bytes', async () => {
    const w = await world();
    const target = join(w.externalDir, 'read-me.txt');
    writeFileSync(target, 'hello-external');
    const out = await w.router.route(readReq('r-read', target), 's1');
    expect(out.status).toBe('executed');
    expect(w.asks).toHaveLength(0);
    expect(out.result).toMatchObject({ canonicalPath: target, bytes: Buffer.byteLength('hello-external') });
    expect(JSON.stringify(out)).not.toContain('OUTSIDE_WORKSPACE');
  });

  it('P0-A9b: external overwrite preview shows old content, approval backs up, backup restores old bytes', async () => {
    const w = await world();
    const target = join(w.externalDir, 'overwrite.txt');
    writeFileSync(target, 'old-content\nline-2');
    const out = await w.router.route(writeReq('r-overwrite', target, 'new-content'), 's1');
    expect(out.status).toBe('executed');
    expect(w.asks).toHaveLength(1);
    const preview = w.asks[0].preview.join('\n');
    expect(preview).toContain('sha256:');
    expect(preview).toContain('old-content');
    expect(readFileSync(target, 'utf8')).toBe('new-content');
    const backupPath = (out.result as { backupPath?: string }).backupPath;
    expect(backupPath).toBeTruthy();
    expect(readFileSync(backupPath!, 'utf8')).toBe('old-content\nline-2');
  });

  it('P0-A9b failure: external overwrite with backup failure leaves target bytes unchanged', async () => {
    const blockerBase = mkdtempSync(join(tmpdir(), 'sparkii-p0-blocker-'));
    const blocked = join(blockerBase, 'backup-blocker');
    writeFileSync(blocked, 'not-a-directory');
    const failing = await world({ choice: 'once' }, { backupDataDir: blocked });
    const target = join(failing.externalDir, 'overwrite-fail.txt');
    writeFileSync(target, 'old-bytes');
    const out = await failing.router.route(writeReq('r-fail', target, 'new-bytes'), 's1');
    expect(out.status).toBe('failed');
    expect(readFileSync(target, 'utf8')).toBe('old-bytes');
  });

  it('P0-A3: external write asks exactly once per attempt and writes after once approval', async () => {
    const w = await world();
    const target = join(w.externalDir, 'a.txt');
    const first = await w.router.route(writeReq('r1', target), 's1');
    expect(first.status).toBe('executed');
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
    expect(readFileSync(target, 'utf8')).toBe('x');
    await w.router.route(writeReq('r2', target), 's1');
    expect(w.asks).toHaveLength(2);
  });

  it('P0-A4: trusted dir 10 writes + 10 reads with 0 ask; removal immediately asks once and does not write', async () => {
    const w = await world({ choice: 'deny' });
    const target = join(w.externalDir, 'ten.txt');
    const added = await w.trustedDirs.add(w.externalDir, 'settings');
    expect(added.ok).toBe(true);
    for (let i = 0; i < 10; i += 1) {
      const out = await w.router.route(writeReq(`t${i}`, target, `v${i}`), 's1');
      expect(out.status).toBe('executed');
    }
    expect(w.asks).toHaveLength(0);
    expect(readFileSync(target, 'utf8')).toBe('v9');
    for (let i = 0; i < 10; i += 1) {
      const out = await w.router.route(readReq(`r${i}`, target), 's1');
      expect(out.status).toBe('executed');
      expect(out.result).toMatchObject({ canonicalPath: target });
    }
    expect(w.asks).toHaveLength(0);
    expect(await w.trustedDirs.remove(w.externalDir)).toEqual({ ok: true });
    const afterRemove = await w.router.route(writeReq('after-remove', target, 'v10'), 's1');
    expect(afterRemove.status).toBe('denied');
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.external-write' });
    expect(readFileSync(target, 'utf8')).toBe('v9');
  });

  it('P0-A5: four high-risk root types ask high-risk on every write, twice, and write only after approval', async () => {
    const w = await world();
    const sshKey = join(w.homeDir, '.ssh', 'id_rsa');
    const bashrc = join(w.homeDir, '.bashrc');
    mkdirSync(dirname(sshKey), { recursive: true });
    const targets = [
      join(w.dataDir, 'probe-a5.txt'),
      join(w.winDir, 'win.ini'),
      sshKey,
      bashrc,
    ];
    for (const [index, target] of targets.entries()) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const before = w.asks.length;
        const content = `ok-${index}-${attempt}`;
        const out = await w.router.route(writeReq(`a5-${index}-${attempt}`, target, content), 's1');
        expect(out.status).toBe('executed');
        expect(w.asks).toHaveLength(before + 1);
        expect(w.asks.at(-1)!.outcome).toMatchObject({
          decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk', memoryEligible: null,
        });
        expect(readFileSync(target, 'utf8')).toBe(content);
      }
    }
    const rejected = await w.trustedDirs.add(w.winDir, 'settings');
    expect(rejected.ok).toBe(false);
  });

  it('P0-A6: dataDir target does not exist before approval; approved write lands; second write asks again', async () => {
    const denied = await world({ choice: 'deny' });
    const deniedTarget = join(denied.dataDir, 'probe.txt');
    const deniedOut = await denied.router.route(writeReq('r-deny', deniedTarget, 'nope'), 's1');
    expect(deniedOut.status).toBe('denied');
    expect(existsSync(deniedTarget)).toBe(false);
    expect(denied.asks[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk' });

    const w = await world();
    const target = join(w.dataDir, 'probe.txt');
    const first = await w.router.route(writeReq('r1', target, 'ok'), 's1');
    expect(first.status).toBe('executed');
    expect(w.asks[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm', risk: 'high-risk' });
    expect(readFileSync(target, 'utf8')).toBe('ok');
    await w.router.route(writeReq('r2', target, 'ok2'), 's1');
    expect(w.asks).toHaveLength(2);
  });

  it('P0-A7: hard-link alias and .sparkii are hard denied even inside a trusted dir', async () => {
    const w = await world();
    await w.trustedDirs.add(w.trustedDir, 'settings');
    const target = join(w.trustedDir, 'alias.txt');
    writeFileSync(join(w.trustedDir, 'orig.txt'), 'x');
    linkSync(join(w.trustedDir, 'orig.txt'), target);
    const deniedAlias = await w.router.route(writeReq('r1', target), 's1');
    expect(deniedAlias.status).toBe('denied');
    const deniedReserved = await w.router.route(writeReq('r2', join(w.workspace, '.sparkii', 'a.txt')), 's1');
    expect(deniedReserved.status).toBe('denied');
    expect(w.asks).toHaveLength(0);
  });

  it('P0-A8: another agent workspace write is external with an impact preview and writes', async () => {
    const w = await world();
    const other = join(w.base, 'Documents', 'Sparkii', 'workspaces', 'other-agent', 'proj-a', 'a.txt');
    mkdirSync(dirname(other), { recursive: true });
    const out = await w.router.route(writeReq('r1', other), 's1');
    expect(out.status).toBe('executed');
    expect(w.asks[0].preview.join('\n')).toContain('可能影响其他智能体 other-agent');
    expect(readFileSync(other, 'utf8')).toBe('x');
  });

  it('P0-A17/A19: scratch ordinary file 0 ask; workspace/scratch/trusted credential files ask high-risk', async () => {
    const w = await world();
    const ordinary = join(w.scratch, 'a.txt');
    expect((await w.router.route(writeReq('scratch-ok', ordinary), 's1')).status).toBe('executed');
    expect(w.asks).toHaveLength(0);
    for (const [id, target] of [
      ['ws-env', join(w.workspace, '.env')],
      ['ws-git', join(w.workspace, '.git', 'config')],
      ['ws-idrsa', join(w.workspace, 'id_rsa')],
      ['scratch-env', join(w.scratch, '.env')],
    ] as const) {
      mkdirSync(dirname(target), { recursive: true });
      const out = await w.router.route(writeReq(id, target, 'k=v'), 's1');
      expect(out.status).toBe('executed');
      expect(w.asks.at(-1)!.outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
    }
    // 读侧同样命中高危：工作区 .env 读也 ask high-risk
    const readEnv = await w.router.route(readReq('read-ws-env', join(w.workspace, '.env')), 's1');
    expect(readEnv.status).toBe('executed');
    expect(w.asks.at(-1)!.outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
    await w.trustedDirs.add(w.externalDir, 'settings');
    const out = await w.router.route(writeReq('trusted-env', join(w.externalDir, '.env'), 'k=v'), 's1');
    expect(out.status).toBe('executed');
    expect(w.asks.at(-1)!.outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
    const dataSettings = await w.router.route(writeReq('data-settings', join(w.dataDir, 'settings.json'), '{}'), 's1');
    expect(dataSettings.status).toBe('executed');
    expect(w.asks.at(-1)!.outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
  });

  it('P0-A18: reading ~/.ssh/id_rsa and dataDir/settings.json asks high-risk but denial returns no content', async () => {
    const deniedWorld = await world({ choice: 'deny' });
    const secret = join(deniedWorld.base, 'home', '.ssh', 'id_rsa');
    mkdirSync(dirname(secret), { recursive: true });
    writeFileSync(secret, 'PRIVATE');
    const denied = await deniedWorld.router.route(readReq('r0', secret), 's1');
    expect(denied.status).toBe('denied');
    expect(deniedWorld.executed).toHaveLength(0);
    expect(deniedWorld.asks[0].outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });

    const w = await world();
    const idRsa = join(w.base, 'home', '.ssh', 'id_rsa');
    mkdirSync(dirname(idRsa), { recursive: true });
    writeFileSync(idRsa, 'PRIVATE');
    writeFileSync(join(w.dataDir, 'settings.json'), '{}');
    expect((await w.router.route(readReq('r1', idRsa), 's1')).status).toBe('executed');
    expect(w.asks.at(-1)!.outcome).toMatchObject({ decision: 'ask', ruleId: 'platform.high-risk-confirm' });
    expect((await w.router.route(readReq('r2', join(w.dataDir, 'settings.json')), 's1')).status).toBe('executed');
    expect(w.asks).toHaveLength(2);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run apps/desktop/test/approval-preview.test.ts apps/desktop/test/approval-p0-acceptance.test.ts`
Expected: FAIL（`approval-preview` 不存在；IPC/runtime 尚未接线、normalizer/executor 缺新选项则在 Task 3/7 后应已部分通过，但接线前 router 无法实例化新 auditMemory/auth）。

- [ ] **Step 3: 实现 preview / runtime / ipc / preload**

`approval-preview.ts`：

```ts
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import type { SecurityAction } from '@sparkii/approval';

const OTHER_WORKSPACE = /\/Sparkii\/workspaces\/([^/]+)\/([^/]+)/i;

export async function buildApprovalPreview(action: SecurityAction): Promise<string[]> {
  const lines: string[] = [];
  for (const resource of action.resources) {
    if (resource.kind !== 'path') continue;
    lines.push(`目标: ${resource.value}`);
    if (action.capability === 'fs.write') {
      const info = await lstat(resource.value).catch(() => undefined);
      if (!info) {
        lines.push('目标尚不存在（将创建新文件）');
      } else if (info.isDirectory()) {
        lines.push('目标是目录');
      } else {
        const buffer = await readFile(resource.value);
        const sha256 = createHash('sha256').update(buffer).digest('hex');
        lines.push(`已存在文件：${buffer.length} bytes，sha256: ${sha256}`);
        lines.push('--- 旧文件前 20 行 ---');
        lines.push(...buffer.toString('utf8').split(/\r?\n/).slice(0, 20));
      }
    }
    // 统一按正斜杠匹配（大小写不敏感），信任目录内的其他智能体工作区也要提示。
    const normalized = resource.value.replace(/\\/g, '/');
    const match = OTHER_WORKSPACE.exec(normalized);
    if (match && resource.scope !== 'workspace') {
      const agentId = match[1];
      const projectKey = match[2];
      lines.push(agentId === action.agentId
        ? `可能影响项目 ${projectKey}`
        : `可能影响其他智能体 ${agentId} 的项目 ${projectKey}`);
    }
  }
  return lines;
}
```

`runtime.ts`：

- 删除 `ShellGrantStore`/`createPiShellReviewer`/`resolveReviewerConfig`/`ShellReviewer` 导入与创建段（`reviewerConfig`、`reviewer`、`reviewerLogger`）。
- `RuntimeSecurity` 删除 `shellGrants`/`reviewer`/`reviewerModel`/`reviewerPolicyVersion`，新增 `trustedDirs: TrustedDirStore; approvalMemory: SessionApprovalMemory;`。
- 在 `const protectedRoots = windowsProtectedRoots(options);` 后：

```ts
    const trustedDirs = createTrustedDirStore({
      dataDir: opts.dataDir,
      probe: pathProbe,
      protectedRoots,
      audit,
      actor: () => runtimeRef?.subject?.userId ?? 'agent',
    });
    await trustedDirs.init();
    const approvalMemory = createSessionApprovalMemory();
```

- 创建 normalizer/executor 时传 `trustedDirs: () => trustedDirs.paths()` 与 `dataDir: opts.dataDir`；security 对象写入 `trustedDirs, approvalMemory`。

`ipc.ts`：

1. 新增导入 `buildApprovalPreview`（`./security/approval-preview.js`）与 `DEFAULT_APPROVAL_TIMEOUT_MS`（`@sparkii/approval`）；删除 `resolveSessionPermissionMode`、`resolvePermissionMode`、`type PlatformPermissionMode`、`REVIEWER_USER_TASK_LIMIT`、`ShellGrantStore` 导入；**在 Task 12 就删除两个 mode IPC handler 整块**（`getPermissionModeState` 4689-4713 与 `setChatPermissionMode` 4715-4750），避免它们继续引用本任务要删的 `reviewerUnavailable`/`lastReviewBySession`/`RuntimeSecurity.reviewer`/`reviewerPolicyVersion`/`shellGrants`；Task 16 只负责删 preload/UI/配置与相应测试。把 `startSessionTask`（919-924）与草稿 `createSession`（2755-2775）的 permissionMode 都改为常量 `'ask'`（旧 auto_review 数据从 Task 12 起就不再生效）：
   ```ts
   // startSessionTask 与草稿 createSession 均直接写：
   permissionMode: 'ask',
   ```
   删除草稿路径的 `let permissionMode ... resolveSessionPermissionMode(...)` 块（2757-2766）；删除 `userTaskBySession` Map（544）、唯一写入（3689 `userTaskBySession.set(...)`）与 `'user-task'` 取消钩子注册整段（964-968，含 `userTaskBySession.delete(sessionId)`）；删除 `shellGrants` 常量（541）与 actionRouter 的 `shellGrants,` 选项（556）；删除 onRevoke 回调中的 `shellGrants.revoke(taskId)` 与 `actionRouter?.clearTask(taskId)`，并删除整段 onRevoke 回调（742-749）；删除 reviewer 取消钩子注册（950-954，`security.reviewer.cancel`）；删除 `reviewerUnavailable`、`lastReviewBySession`（546-553）、`reviewShell` 回调及 reviewer 取消钩子；`createRuntimeActionRouter` 替换片段中不再有 `userTaskOf`/`reviewShell`/`shellGrants`。
2. `runtime.ts`：删除 `ShellGrantStore`/`createPiShellReviewer`/`resolveReviewerConfig`/`ShellReviewer` 导入与创建段（`reviewerConfig`/`reviewer`/`reviewerLogger`，约 399-437）；`RuntimeSecurity` 删除 `shellGrants`/`reviewer`/`reviewerModel`/`reviewerPolicyVersion`，新增 `trustedDirs`/`approvalMemory`（见上）。`createRuntimeActionRouter` 参数改为：

```ts
  const actionRouter = rt.security
    ? createRuntimeActionRouter({
      lifecycle: rt.security.taskLifecycle,
      normalizer: rt.security.actionNormalizer,
      allowShellExecution: rt.security.hostShellReport.status === 'available',
      approvalMemory: rt.security.approvalMemory,
      profilePolicyOf: (profileId) => rt.security?.profilePolicies.get(profileId)
        ?? {
          defaultPermissionMode: 'ask',
          allowedPermissionModes: ['ask'],
          requireApproval: [],
          timeoutMs: 300_000,
        },
      platformReady: (action) => Boolean(rt.security
        && rt.security.profilePolicies.has(action.profileId)
        && rt.security.platformReadyFor(action)),
      async execute(action, grant, auth) {
        if (!rt.security) throw new Error('platform security unavailable');
        if (action.capability === 'fs.write') {
          return { result: await rt.security.workspaceExecutor.execute(action, grant, auth) };
        }
        if (action.capability === 'fs.read') {
          const target = action.resources.find((resource) => resource.kind === 'path');
          return { result: { authorized: true, canonicalPath: target?.value } };
        }
        if (action.capability === 'process.exec') {
          const payload = (action.payload ?? {}) as { command?: unknown; timeout?: unknown };
          const command = String(payload.command ?? '');
          if (!command.trim()) throw new Error('empty shell command');
          await rt.security.workspaceExecutor.ensureWorkspace(grant);
          const requested = Number(payload.timeout ?? 60_000);
          const timeoutMs = Number.isFinite(requested)
            ? Math.max(1_000, Math.min(300_000, Math.floor(requested)))
            : 60_000;
          const result = await rt.security.hostShell.run({
            taskId: grant.taskId, workspaceRoot: grant.workspaceRoot,
            scratchRoot: grant.scratchRoot, command, timeoutMs,
          });
          return { result: {
            exitCode: result.exitCode,
            output: `${result.stdout}${result.stderr}`,
            timedOut: result.timedOut,
            executionBoundary: 'host',
            backend: rt.security.hostShellReport.backend,
            truncated: result.truncated,
          } };
        }
        throw new Error(`execution backend unavailable for ${action.capability}`);
      },
      async requestApproval(action, _grant, outcome) {
        const previewLines = await buildApprovalPreview(action);
        const decision = await broker.request({
          requestId: action.id,
          toolName: action.toolName,
          targetSystem: `platform:${action.capability}`,
          summary: (() => {
            const impact = previewLines.find((line) => line.startsWith('可能影响'));
            const labels: Record<string, string> = { write: '写入', edit: '编辑', delete: '删除', move: '移动' };
            const label = labels[action.toolName] ?? action.toolName;
            return action.capability === 'fs.write' && impact ? `${impact}：${label}` : action.reason;
          })(),
          preview: { kind: 'text', lines: previewLines },
          payload: action.payload,
          risk: outcome.risk ?? action.risk,
          executionMode: 'caller',
          capability: action.capability,
          resourceKind: action.resources[0]?.kind,
          memoryEligible: outcome.memoryEligible ?? null,
          highRiskCategory: action.resources.find((r) => r.highRiskReason)?.highRiskReason,
        }, { sessionId: action.sessionId, profileId: action.profileId });
        if (!decision.approved) return { choice: 'deny' as const };
        const proposal = rt.gate.get(decision.proposalId);
        if (!proposal || proposal.status !== 'approved' || proposal.privacyRedacted || !proposalMatchesAction(proposal, action)) {
          return { choice: 'deny' as const };
        }
        const choice = decision.approvalScope === 'session'
          ? 'session' as const
          : decision.approvalScope === 'trust-dir'
            ? 'trust-dir' as const
            : 'once' as const;
        return { choice, proposalId: proposal.id };
      },
      trustDirectory: async (action, grant) => {
        if (!rt.security) return { ok: false as const, code: 'UNAVAILABLE', message: '平台安全层不可用' };
        const target = action.resources.find((resource) => resource.kind === 'path');
        if (!target) return { ok: false as const, code: 'NO_TARGET', message: '动作没有路径目标' };
        const dir = dirname(target.value);
        const added = await rt.security.trustedDirs.add(dir, 'approval-card', { workspaceRoot: grant.workspaceRoot });
        if (!added.ok) return added;
        return {
          ok: true as const,
          rollback: async () => { await rt.security?.trustedDirs.remove(dir); },
        };
      },
      validateApproval(action, resolution) {
        if (resolution.choice === 'deny') return null;
        const proposal = rt.gate.get(resolution.proposalId);
        if (!proposal || proposal.status !== 'approved' || proposal.privacyRedacted || !proposalMatchesAction(proposal, action)) return null;
        return canonicalActionForApproval(action, proposal);
      },
      async revalidate(action, grant) {
        if (!rt.security) return false;
        try {
          for (const resource of action.resources) {
            if (resource.kind !== 'path') continue;
            const inspected = await rt.security.pathProbe.inspect(resource.value);
            if (resource.identity && inspected.identity !== resource.identity) return false;
            if (resource.parentIdentity) {
              const parent = await rt.security.pathProbe.inspect(dirname(inspected.canonicalPath));
              if (parent.identity !== resource.parentIdentity) return false;
            }
          }
          const root = await rt.security.pathProbe.inspect(grant.workspaceRoot);
          const liveTask = rt.security.taskLifecycle.assertActive(grant.sessionId, grant.taskId);
          const expectedIdentity = rt.security.workspaceExecutor.liveWorkspaceIdentity(grant.taskId)
            ?? liveTask.workspaceIdentity;
          return root.identity === expectedIdentity || root.exists === false;
        } catch {
          return false;
        }
      },
      audit: rt.audit,
      actor: () => rt.subject?.userId ?? 'agent',
      platformName: process.platform,
      sandboxVersion: rt.security?.hostShellReport.version,
    })
    : null;
```

3. 确认删除 `taskGrants.onRevoke` 回调（`actionRouter` 无任务级状态；两个 mode IPC handler、其导入与 `permission-mode.changed` 在本任务 Step 3 bullet 1/2 已删，Task 16 只删 preload/UI/配置及测试）。
4. `decideApproval` 的 `approvalScope` 参数类型改为 `'once' | 'session' | 'trust-dir'`；其余 report.export 执行段 P0 保留不变（P0b 才迁 `connector-action-executor`）。
5. `sparkii:listPendingApprovals` 返回时补 `timeoutMs` 兼容：

```ts
  ipcMain.handle('sparkii:listPendingApprovals', () =>
    rt.gate.listPending().map((proposal) => ({
      ...proposal,
      timeoutMs: proposal.timeoutMs
        ?? rt.profiles.get(proposal.profileId)?.profile.security.approval.timeoutMs
        ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    })));
```

6. `preload/api-types.ts`：`decideApproval(... approvalScope?: 'once' | 'session' | 'trust-dir')`；新增 `TrustedDirView { path: string; addedAt: number; source: 'settings' | 'approval-card' }` 与三个方法；`preload/api.ts` 用 `invoke('listTrustedDirs')` 等转发。

- [ ] **Step 4: 跑测试、类型检查与残留清零确认通过**

Run: `pnpm vitest run apps/desktop/test/approval-preview.test.ts apps/desktop/test/approval-p0-acceptance.test.ts apps/desktop/test/preload-api.test.ts`
Run: `pnpm --filter @sparkii/desktop typecheck`
Run: `rg -n "userTaskBySession|userTaskOf|reviewerUnavailable|lastReviewBySession|reviewShell" apps/desktop/electron/main`
Expected: 测试 PASS；`typecheck` PASS（Phase B 门禁：mode handler 已删、reviewer/shellGrants 字段已从 runtime/ipc 移除后无悬空引用）；`rg` 无输出（0 条）。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/electron/main/security/approval-preview.ts apps/desktop/electron/main/runtime.ts apps/desktop/electron/main/ipc.ts apps/desktop/electron/preload/api-types.ts apps/desktop/electron/preload/api.ts apps/desktop/test/approval-preview.test.ts apps/desktop/test/approval-p0-acceptance.test.ts apps/desktop/test/preload-api.test.ts
git commit -m "feat(security): wire trusted dirs, approval memory and previews into Main IPC"
```

---

## Task 13: 本地守卫收口 + edit 去额外 read + 启用通用智能体 bash + backupPath 回传

**Files:**
- Modify: `packages/agent-host/src/workspace-guard.ts:1-384`
- Modify: `packages/agent-host/src/tool-registry.ts:65-190`
- Modify: `packages/agent-host/src/coding-tools.ts:1-254`
- Modify: `packages/agent-host/src/workspace-tools.ts:44-130`
- Modify: `packages/agent-host/src/workspace-search-tools.ts:293-307`
- Test: `packages/agent-host/test/coding-tools.test.ts`
- Test: `packages/agent-host/test/workspace-tools.test.ts`
- Test: `packages/agent-host/test/tool-registry.test.ts`
- Test: `packages/agent-host/test/workspace-guard.test.ts`

**Interfaces:**
- Consumes: `WorkspaceGuardError`/`isPlatformReservedPath`（现有）；`ActionExecutionResult.result` 含 `{ path?: string; backupPath?: string }`（Task 7）。
- Produces（`workspace-guard.ts`）：
  - `GuardedReadPath` 失败分支 code 类型从 `Exclude<WorkspacePathErrorCode, 'DIRECTORY' | 'INVALID_PATH' | 'REPARSE_POINT'>` 改为 `Exclude<WorkspacePathErrorCode, 'DIRECTORY'>`（允许 `INVALID_PATH`/`REPARSE_POINT`；`guardErrorMessage` 已有这两个 case）。
  - `async function resolveAuthorizedReadPath(canonicalPath: string, options?: { rejectReparse?: boolean; deferHardlink?: boolean }): Promise<GuardedReadPath>`：只拒绝 `.sparkii`、reparse、硬链接别名；不检查 workspace 包含、不按凭据名硬拒绝。
  - `async function preflightToolPath(workspaceRoot: string, rawPath: string): Promise<ResolvedWorkspacePath>`：失败分支用 `guardErrorMessage(checked.code, raw, resolvedPath, workspaceRoot)` 生成 `message`/`suggestion`；相对路径基于 workspaceRoot，绝对路径原样；仅拒绝空路径/`.sparkii`/reparse/硬链接别名。
  - 现有 `resolveWorkspacePath`/`resolveGuardedReadPath` 改为委托上述语义（不再返回 `OUTSIDE_WORKSPACE`/`TRUST_ANCHOR`）。
- Produces（coding-tools）：`write`/`edit` 返回 `details.backupPath`；`edit` 不再调用 `requestToolAction('read')`；`bash` 调用 Main `requestAction({toolName:'bash',args:{command,cwd:workspaceRoot,timeout}})` 并把 `{exitCode, output}` 回给 Pi。

- [ ] **Step 1: 写失败测试**

`packages/agent-host/test/coding-tools.test.ts`：

```ts
it('sends bash through Main instead of returning the disabled stub', async () => {
  const h = harness();
  h.requestAction.mockResolvedValueOnce(executed('bash-1', { exitCode: 0, output: 'v22\n' }));
  const bash = createCodingToolDefinitions(h.context).find((d) => d.name === 'bash')!;
  const chunks: string[] = [];
  const result = await (bash as any).execute(
    'call-bash',
    { command: 'node --version' },
    undefined,
    { onData: (b: Buffer) => chunks.push(b.toString()) },
    toolCtx,
  );
  expect(h.requestAction).toHaveBeenCalledWith(expect.objectContaining({
    toolName: 'bash',
    args: { command: 'node --version', cwd: h.context.workspaceRoot, timeout: 60_000 },
  }));
  expect(result.exitCode ?? 0).toBe(0);
  expect(chunks.join('')).toContain('v22');
});

it('sends edit once without an extra Main read authorization', async () => {
  const h = harness();
  await writeFile(join(h.context.workspaceRoot, 'a.txt'), 'old');
  const edit = createCodingToolDefinitions(h.context).find((d) => d.name === 'edit')!;
  await (edit as any).execute('call-edit', { path: join(h.context.workspaceRoot, 'a.txt'), edits: [{ oldText: 'old', newText: 'new' }] }, undefined, undefined, toolCtx);
  expect(h.requestAction).toHaveBeenCalledTimes(1);
  expect(h.requestAction.mock.calls[0][0]).toMatchObject({ toolName: 'edit' });
});

it('allows an absolute external write to reach Main without OUTSIDE_WORKSPACE', async () => {
  const h = harness();
  const target = join(tmpdir(), 'sparkii-external-write-test', 'a.txt');
  const write = createCodingToolDefinitions(h.context).find((d) => d.name === 'write')!;
  await (write as any).execute('call-write', { path: target, content: 'x' }, undefined, undefined, toolCtx);
  expect(h.requestAction).toHaveBeenCalledWith(expect.objectContaining({
    toolName: 'write',
    args: { path: target, content: 'x' },
  }));
});

it('returns details.backupPath from the Main execution result', async () => {
  const h = harness();
  const backupPath = join(tmpdir(), 'backup-a.txt');
  h.requestAction.mockResolvedValueOnce(executed('write-1', { path: join(h.context.workspaceRoot, 'a.txt'), backupPath }));
  const write = createCodingToolDefinitions(h.context).find((d) => d.name === 'write')!;
  const out = await (write as any).execute('call-write', { path: join(h.context.workspaceRoot, 'a.txt'), content: 'x' }, undefined, undefined, toolCtx);
  expect((out as any).details?.backupPath).toBe(backupPath);
});
```

`packages/agent-host/test/workspace-tools.test.ts`：

```ts
it('forwards an external delete target to Main instead of throwing OUTSIDE_WORKSPACE', async () => {
  const requests: RuntimeActionRequest[] = [];
  const ctx = {
    ...baseCtx,
    requestAction: async (r: RuntimeActionRequest) => {
      requests.push(r);
      return {
        requestId: r.requestId,
        status: 'executed' as const,
        decision: { decision: 'allow' as const, ruleId: 'workspace.write', reason: 'workspace' },
        result: { path: '/tmp/external' },
      };
    },
  };
  const del = createDeleteToolDefinition(ctx);
  await (del as any).execute('call-del', { path: '/tmp/external' });
  expect(requests).toHaveLength(1);
  expect(requests[0].args.path).toBe('/tmp/external');
});
```

`packages/agent-host/test/tool-registry.test.ts`：

```ts
it('runs external read, ls, grep and find with Main canonicalPath and no OUTSIDE_WORKSPACE', async () => {
  const ws = mkdtempSync(join(tmpdir(), 'ws-ext-'));
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  const file = join(outside, 'note.txt');
  writeFileSync(file, 'hello external content');
  const requests: RuntimeActionRequest[] = [];
  const requestAction = vi.fn(async (r) => {
    requests.push(r);
    const target = typeof r.args.path === 'string' && r.args.path ? r.args.path : ws;
    return {
      requestId: (r as RuntimeActionRequest).requestId,
      status: 'executed' as const,
      decision: { decision: 'allow' as const, ruleId: 'workspace.read', reason: 'read' },
      result: { canonicalPath: target },
    };
  });
  const defs = resolveToolDefinitions(['read', 'ls', 'grep', 'find'], {
    cwd: ws, workspaceRoot: ws, propose, requestAction,
  });
  const byName = new Map(defs.map((d) => [d.name, d]));
  const readResult = await (byName.get('read') as any).execute('c-read', { path: file }, undefined, undefined, { cwd: ws });
  expect(JSON.stringify(readResult)).toContain('hello external content');
  expect(JSON.stringify(readResult)).not.toContain('OUTSIDE_WORKSPACE');
  for (const [name, args] of [
    ['ls', { path: outside }],
    ['grep', { pattern: 'hello', path: outside }],
    ['find', { path: outside, pattern: '*.txt' }],
  ] as const) {
    const out = await (byName.get(name) as any).execute(`c-${name}`, args, undefined, undefined, { cwd: ws });
    expect(JSON.stringify(out)).not.toContain('OUTSIDE_WORKSPACE');
  }
  expect(requests.map((r) => r.toolName).sort()).toEqual(['find', 'grep', 'ls', 'read']);
});
```

`packages/agent-host/test/workspace-guard.test.ts`：改写旧 `OUTSIDE_WORKSPACE`/`TRUST_ANCHOR` 用例：

```ts
it('allows outside and credential paths locally (Main is the authority), keeps hard denies', async () => {
  expect(await resolveAuthorizedReadPath('/outside/a.txt', { rejectReparse: true })).toMatchObject({ ok: true });
  expect(await resolveAuthorizedReadPath('/ws/.env', { rejectReparse: true })).toMatchObject({ ok: true });
  expect(await preflightToolPath('/ws', '/ws/.sparkii/a.txt')).toMatchObject({ ok: false, code: 'PLATFORM_RESERVED' });
});
```

（保留真实临时目录的 hardlink/reparse 拒绝用例，改为调用 `resolveAuthorizedReadPath`/`preflightToolPath`。）

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/agent-host/test/coding-tools.test.ts packages/agent-host/test/workspace-tools.test.ts packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/workspace-guard.test.ts`
Expected: FAIL（bash 仍返回禁用；edit 发 read；外部路径报 OUTSIDE_WORKSPACE；新导出不存在）。

- [ ] **Step 3: 实现本地守卫收口与 shell 工具改造**

`workspace-guard.ts` 新增（保留 `isPlatformReservedPath`、`WorkspaceGuardError`）：

```ts
// 替换现有 GuardedReadPath 失败分支 code 类型：
export type GuardedReadPath =
  | { ok: true; canonicalPath: string }
  | {
      ok: false;
      code: Exclude<WorkspacePathErrorCode, 'DIRECTORY'>;
      message: string;
      resolvedPath?: string;
    };

async function hasReparseComponent(path: string): Promise<string | undefined> {
  let current = resolve(path);
  for (;;) {
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) return current;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export async function resolveAuthorizedReadPath(
  canonicalPath: string,
  options: ResolveGuardedPathOptions & { rejectReparse?: boolean } = {},
): Promise<GuardedReadPath> {
  const candidate = await canonicalOrMissing(resolve(canonicalPath));
  if (isPlatformReservedPath(candidate.canonicalPath)) {
    return { ok: false, code: 'PLATFORM_RESERVED', message: '.sparkii 是平台保留目录', resolvedPath: candidate.canonicalPath };
  }
  if (options.rejectReparse) {
    const link = await hasReparseComponent(candidate.canonicalPath);
    if (link) {
      return { ok: false, code: 'REPARSE_POINT', message: `路径组件是符号链接：${link}`, resolvedPath: link };
    }
  }
  if (candidate.exists && !options.deferHardlink) {
    const info = await lstat(candidate.canonicalPath, { bigint: true });
    if (info.isSymbolicLink()) {
      return { ok: false, code: 'REPARSE_POINT', message: '目标是符号链接', resolvedPath: candidate.canonicalPath };
    }
    if (!info.isDirectory() && info.nlink > 1n) {
      return { ok: false, code: 'HARDLINK', message: 'hard-linked file is protected', resolvedPath: candidate.canonicalPath };
    }
  }
  return { ok: true, canonicalPath: candidate.canonicalPath };
}

export async function preflightToolPath(
  workspaceRoot: string,
  rawPath: string,
): Promise<ResolvedWorkspacePath> {
  const raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!raw) {
    return {
      ok: false, rawPath: raw, resolvedPath: workspaceRoot, workspaceRoot,
      code: 'INVALID_PATH', message: '路径不能为空', suggestion: '请提供相对工作区根或绝对路径',
    };
  }
  const absolute = isAbsolute(raw) ? resolve(raw) : resolve(workspaceRoot, raw);
  const checked = await resolveAuthorizedReadPath(absolute, { rejectReparse: true });
  if (!checked.ok) {
    const resolvedPath = checked.resolvedPath ?? absolute;
    const { message, suggestion } = guardErrorMessage(checked.code, raw, resolvedPath, workspaceRoot);
    return {
      ok: false, rawPath: raw, resolvedPath, workspaceRoot,
      code: checked.code, message, suggestion,
    };
  }
  const rel = relative(resolve(workspaceRoot), checked.canonicalPath);
  return {
    ok: true, rawPath: raw, absolutePath: absolute, canonicalPath: checked.canonicalPath,
    workspaceRoot, relativePath: rel ? rel.replace(/\\/g, '/') : '.',
  };
}

```

同时修改现有 `resolveGuardedReadPath(root, target, skillsDir, options)` 删除 `allowed`/`OUTSIDE_WORKSPACE`/`isTrustAnchorPath` 分支，直接 `return resolveAuthorizedReadPath(resolve(target), { ...options, rejectReparse: true })`；`resolveWorkspacePath` 改用 `preflightToolPath`（`skillsDir` 选项保留但不再强制包含，仍拒绝 `.sparkii`/reparse/硬链接）。

`tool-registry.ts` 的 `withWorkspaceGuard`：将外部绝对路径判定与 Main canonicalPath 接入：

```ts
import { isAbsolute } from 'node:path';
import { resolveAuthorizedReadPath } from './workspace-guard.js';

// inside execute:
const path: unknown = params?.path;
const rawPath = typeof path === 'string' && path.trim() ? path : '.';
const absolute = isAbsolute(rawPath) ? resolve(rawPath) : resolve(pathCwd, rawPath);
if (isPlatformReservedPath(absolute)) { /* existing reserved error */ }
const skillPath = Boolean(typeof path === 'string' && skillsDir && isPathInside(skillsDir, absolute));
const insideWorkspace = isPathInside(root, absolute);
if (!existsSync(root) && insideWorkspace && !skillPath) {
  /* existing WORKSPACE_NOT_CREATED error */
}
let targetPath = absolute;
if (!skillPath && requestAction) {
  const result = await requestAction({ requestId: randomUUID(), toolCallId, toolName: def.name, args: { ...params, path: absolute } });
  if (result.status !== 'executed') { /* existing denial result */ }
  const authorized = result.result as { canonicalPath?: unknown } | undefined;
  const authorizedPath = typeof authorized?.canonicalPath === 'string' ? authorized.canonicalPath : absolute;
  const guarded = await resolveAuthorizedReadPath(authorizedPath, { rejectReparse: true });
  if (!guarded.ok) {
    report('denied', toolCallId, rawPath, guarded.resolvedPath ?? authorizedPath, guarded.code, `tool.guard.${guarded.code.toLowerCase()}`);
    return toolErrorResult(guarded.message, guarded.code);
  }
  targetPath = guarded.canonicalPath;
} else {
  const guarded = await resolveAuthorizedReadPath(absolute, { rejectReparse: true });
  if (!guarded.ok) { /* report + return toolErrorResult */ }
  targetPath = guarded.canonicalPath;
}
```

保留目录检查、`stat` 目录检查、`report` 与 `original(toolCallId, { ...params, path: targetPath }, ...)`。

`workspace-search-tools.ts`：`executeGrep(ctx?.cwd ?? cwd, { ...params, path: params.path ?? '.' }, signal)` 改为：

```ts
const searchCwd = cwd;
const searchPath = typeof params.path === 'string' && params.path ? params.path : '.';
executeGrep(searchCwd, { ...params, path: searchPath }, signal)
```

（`withWorkspaceGuard` 已将 Main 返回的 canonicalPath 作为 `params.path` 传入，绝对路径不受 cwd 影响；`.sparkii` exclude 与 canonical 复核保留。）

`coding-tools.ts`：

```ts
import { resolveAuthorizedReadPath, preflightToolPath } from './workspace-guard.js';

// 删除 guardPath；withWorkspacePathResolution 内改为：
const resolved = await preflightToolPath(ctx.workspaceRoot, rawPath);
if (!resolved.ok) {
  reportCodingToolOutcome(ctx, 'denied', def.name, toolCallId, rawPath, resolved.resolvedPath, resolved.code, `tool.guard.${resolved.code.toLowerCase()}`);
  throw workspaceGuardError(resolved);
}
// ... pass path: resolved.absolutePath to original; after output attach backup details from map
```

在 `createCodingToolDefinitions` 内：

```ts
  const executionMeta = new Map<string, { canonicalPath?: string; backupPath?: string }>();
  const bash = createBashToolDefinition(pathCwd, {
    operations: {
      exec: async (command: string, _cwd: string, opts: { onData: (data: Buffer) => void; timeout?: number }) => {
        const requested = Number(opts?.timeout ?? 60_000);
        const timeout = Number.isFinite(requested)
          ? Math.max(1_000, Math.min(300_000, Math.floor(requested)))
          : 60_000;
        const result = await requestToolAction(ctx, 'bash', { command, cwd: ctx.workspaceRoot, timeout });
        if (result.status !== 'executed') throw executionError('Shell', result);
        const out = result.result as { exitCode?: number; output?: string; timedOut?: boolean } | undefined;
        if (typeof out?.output === 'string' && out.output) opts.onData(Buffer.from(out.output));
        return { exitCode: typeof out?.exitCode === 'number' ? out.exitCode : out?.timedOut ? 124 : 0 };
      },
    },
  });
```

`edit` 的 `readFile` 删除 `requestToolAction('read')`：

```ts
      readFile: async (absolutePath: string) => {
        const guarded = await resolveAuthorizedReadPath(absolutePath, { rejectReparse: true });
        if (!guarded.ok) {
          throw new WorkspaceGuardError(guarded.code, `拒绝访问：[${guarded.code}] ${guarded.message}`, absolutePath, guarded.resolvedPath ?? absolutePath, ctx.workspaceRoot);
        }
        return readFile(guarded.canonicalPath);
      },
      access: async (absolutePath: string) => {
        const guarded = await resolveAuthorizedReadPath(absolutePath, { rejectReparse: true });
        if (!guarded.ok) throw new WorkspaceGuardError(guarded.code, guarded.message, absolutePath, guarded.resolvedPath ?? absolutePath, ctx.workspaceRoot);
        await access(guarded.canonicalPath);
      },
      writeFile: async (absolutePath: string, content: string) => {
        const result = await requestToolAction(ctx, 'edit', { path: absolutePath, content });
        if (result.status !== 'executed') throw executionError('编辑', result);
        const info = result.result as { path?: string; backupPath?: string } | undefined;
        const callId = activeToolCallId.getStore();
        if (callId && info) executionMeta.set(callId, { canonicalPath: info.path, backupPath: info.backupPath });
      },
```

`write` 的 `mkdir` 保留 `preflightToolPath(ctx.workspaceRoot, dir)` 校验（不实际 mkdir），`writeFile` 同 edit 捕获 `executionMeta`。`withWorkspacePathResolution(def, ctx, executionMeta)` 在 `original` 返回后：

```ts
      const info = executionMeta.get(toolCallId);
      executionMeta.delete(toolCallId);
      const output = await original(toolCallId, { ...params, path: resolved.absolutePath }, signal, onUpdate, sessionCtx);
      if (info && output && typeof output === 'object') {
        return {
          ...output,
          details: {
            ...((output as { details?: Record<string, unknown> }).details ?? {}),
            ...(info.canonicalPath ? { path: info.canonicalPath } : {}),
            ...(info.backupPath ? { backupPath: info.backupPath } : {}),
          },
        };
      }
      return output;
```

`workspace-tools.ts` 的 `targetPath`：将 `resolveWorkspacePath(ctx.workspaceRoot, rawPath, { rejectReparse: true })` 替换为 `preflightToolPath(ctx.workspaceRoot, rawPath)`，保留 `rejectReservedDescendants` 与错误上报；`resolveWorkspacePath` 旧导入删除。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run packages/agent-host/test/coding-tools.test.ts packages/agent-host/test/workspace-tools.test.ts packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/workspace-guard.test.ts`
Run: `pnpm --filter @sparkii/desktop typecheck`
Expected: PASS（`GuardedReadPath`/`preflightToolPath` 类型闭合，electron tsconfig 编译 `@sparkii/agent-host` 源无错误）。

- [ ] **Step 5: 提交**

```bash
git add packages/agent-host/src/workspace-guard.ts packages/agent-host/src/tool-registry.ts packages/agent-host/src/coding-tools.ts packages/agent-host/src/workspace-tools.ts packages/agent-host/src/workspace-search-tools.ts packages/agent-host/test/coding-tools.test.ts packages/agent-host/test/workspace-tools.test.ts packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/workspace-guard.test.ts
git commit -m "feat(agent-host): move path authority to Main and enable safe shell execution"
```

---

## Task 14: 审批 UI 收敛（ApprovalCard / HighRiskApprovalDialog / present / ApprovalInbox）

**Files:**
- Modify: `apps/desktop/src/trust/types.ts:1-40`
- Modify: `apps/desktop/src/trust/present.ts:1-78`
- Modify: `apps/desktop/src/trust/ApprovalCard.tsx:1-62`
- Modify: `apps/desktop/src/trust/HighRiskApprovalDialog.tsx:1-52`
- Modify: `apps/desktop/src/trust/ApprovalInbox.tsx:1-150`
- Test: `apps/desktop/test/approval-present.test.ts`
- Test: `apps/desktop/test/approval-inbox.test.tsx`
- Test: `apps/desktop/test/approval-trust.test.tsx`

**Interfaces:**
- Consumes: `DEFAULT_APPROVAL_TIMEOUT_MS`（Task 10）；`Proposal` 新字段 `timeoutMs/capability/resourceKind/memoryEligible/highRiskCategory`。
- Produces:
  - `ApprovalProposalLike` 增加可选 `timeoutMs?: number; capability?: string; resourceKind?: string; memoryEligible?: 'session-shell' | 'session-tool' | null; highRiskCategory?: string`
  - `ApprovalViewModel` 增加 `highRiskCategory: string | null` 与 `actions: { reject:'拒绝'; allow:'允许'; allowOnce: string; confirmAllow:'再次确认允许'; session: string | null; trustDir: string | null }`
  - `ApprovalCardProps` 增加 `claimOnMount?: boolean`；`onDecide` 参数 `scope?: 'once' | 'session' | 'trust-dir'`；`ApprovalCard` 自行在 `claimOnMount` 时调用 `useApprovalInbox().claim/release`（内部子组件）。
  - `HighRiskApprovalDialog` 删除 `timeoutMs = 120000` 默认值，倒计时 `proposal.createdAt + (proposal.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS)`；文案固定包含「高风险操作，可能影响应用数据/系统/凭据，每次都会再次询问」。
  - `ApprovalInbox.decide` / `InboxValue.decide` 的 scope 类型为 `'once' | 'session' | 'trust-dir'`。

- [ ] **Step 1: 写失败测试**

`approval-trust.test.tsx` 与 `approval-present.test.ts`：先替换旧断言（`approval-trust.test.tsx:110` 的 `'可能无法恢复'` → 固定警示文案；`approval-present.test.ts:31-42` 的 `'可能无法恢复'` 与 actions 精确对象 → 新文案 + `toMatchObject` 含 `allowOnce/session/trustDir`；同时删除 `ApprovalCenter` describe），再新增（`Countdown` 渲染 `${left}s` 秒数，断言 `/^(300|299|298)s$/` 与 `/^(60|59|58)s$/`，不修改 `packages/ui/src/patterns/Countdown.tsx`）：

```ts
const base = { summary: 'x', risk: 'write', preview: { kind: 'text', lines: [] } };

it('offers session memory only for ordinary shell and trust-dir only for external path writes', () => {
  const shell = present({ ...base, targetSystem: 'platform:process.exec', capability: 'process.exec', memoryEligible: 'session-shell', risk: 'write' });
  expect(shell.actions.session).toBe('本会话允许普通 Shell');
  expect(shell.actions.trustDir).toBeNull();
  const external = present({ ...base, capability: 'fs.write', resourceKind: 'path', memoryEligible: null, risk: 'write' });
  expect(external.actions.trustDir).toBe('信任此目录');
  expect(external.actions.allowOnce).toBe('仅本次');
  expect(external.actions.session).toBeNull();
  const high = present({ ...base, risk: 'high-risk', highRiskCategory: 'app-data' });
  expect(high.subtitle).toContain('高风险操作，可能影响应用数据/系统/凭据，每次都会再次询问');
  expect(high.highRiskCategory).toBe('app-data');
  expect(high.actions.session).toBeNull();
  expect(high.actions.trustDir).toBeNull();
});
```

`approval-inbox.test.tsx`：把 `InlineApprovalCard` 改为 `<ApprovalCard proposal={...} claimOnMount />`；scope 断言从 `'task'` 改为 `'session'`：

```ts
it('passes session scope for ordinary shell only', async () => {
  const decideApproval = vi.fn(async () => ({}));
  renderCard(proposal({ targetSystem: 'platform:process.exec', capability: 'process.exec', risk: 'write', memoryEligible: 'session-shell' }), decideApproval);
  fireEvent.click(await screen.findByText('本会话允许普通 Shell'));
  await waitFor(() => expect(decideApproval).toHaveBeenCalledWith('p1', true, undefined, 'session'));
});

it('offers reject / only-this-time / trust-this-dir for an external path write', async () => {
  renderCard(proposal({ capability: 'fs.write', resourceKind: 'path', risk: 'write', memoryEligible: null }), vi.fn(async () => ({})));
  expect(screen.getByText('仅本次')).toBeTruthy();
  expect(screen.getByText('信任此目录')).toBeTruthy();
  expect(screen.queryByText('本会话允许普通 Shell')).toBeNull();
});

it('excludes a claimed inline card from the unclaimed drawer list', async () => {
  const api = {
    listPendingApprovals: async () => [proposal({ capability: 'fs.write', resourceKind: 'path', risk: 'write', memoryEligible: null })],
    decideApproval: vi.fn(async () => ({})),
    on: () => () => {},
  };
  render(
    <ApprovalInboxProvider api={api as never}>
      <ApprovalCard proposal={proposal({ capability: 'fs.write', resourceKind: 'path', risk: 'write', memoryEligible: null }) as never} claimOnMount />
      <ApprovalDrawer open currentSessionId="g1" onClose={() => {}} />
    </ApprovalInboxProvider>,
  );
  await screen.findByTestId('approval-queue-item');
  await waitFor(() => expect(screen.getAllByTestId('approval-queue-item')).toHaveLength(1));
  expect(screen.getByText('没有待确认的事项')).toBeTruthy();
});
```

（`approval-inbox.test.tsx` 顶部补充导入 `ApprovalCard`、`ApprovalDrawer` 与 `waitFor`。）

`approval-trust.test.tsx`：先删除第 7 行 `import { ApprovalCenter } from '../src/trust/ApprovalCenter.js';` 与第 26-47 行整个 `describe('ApprovalCenter', ...)` 块（否则导入已删模块）；再把现有 `requires a second confirm for high-risk approvals` 用例中的 `expect(await screen.findByText('可能无法恢复')).toBeTruthy()` 改为 `expect(await screen.findByText(/高风险操作，可能影响应用数据\/系统\/凭据，每次都会再次询问/)).toBeTruthy()`，其余两击确认保持；HighRisk 新测试改为（现有 `Countdown` 渲染 `${left}s` 秒数，不改 Countdown 组件，也不改 packages/ui 测试）：

```ts
it('shows the fixed red warning copy and two-click confirmation with a 300s default countdown', async () => {
  const decideApproval = vi.fn(async () => ({}));
  renderApproval(<HighRiskApprovalDialog />, [
    { ...PROPOSAL, risk: 'high-risk', summary: '永久删除 reports/', timeoutMs: 300_000 },
  ], decideApproval);
  expect(await screen.findByText(/高风险操作，可能影响应用数据\/系统\/凭据，每次都会再次询问/)).toBeTruthy();
  // Countdown 格式为 `${Math.max(0, Math.ceil((until - Date.now()) / 1000))}s`，300s 超时显示 300s/299s。
  expect(document.querySelector('.ui-countdown')?.textContent).toMatch(/^(300|299|298)s$/);
  fireEvent.click(screen.getByText('允许'));
  expect(decideApproval).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('再次确认允许'));
  await waitFor(() => expect(decideApproval).toHaveBeenCalled());
  expect(decideApproval.mock.calls[0].slice(0, 2)).toEqual(['p1', true]);
});

it('accepts a 60s profile timeout and never shows memory/trust buttons', async () => {
  renderApproval(<HighRiskApprovalDialog />, [{ ...PROPOSAL, risk: 'high-risk', timeoutMs: 60_000 }]);
  expect(await screen.findByText(/高风险操作/)).toBeTruthy();
  expect(document.querySelector('.ui-countdown')?.textContent).toMatch(/^(60|59|58)s$/);
  expect(screen.queryByText('本会话允许普通 Shell')).toBeNull();
  expect(screen.queryByText('信任此目录')).toBeNull();
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run apps/desktop/test/approval-present.test.ts apps/desktop/test/approval-inbox.test.tsx apps/desktop/test/approval-trust.test.tsx`
Expected: FAIL（新按钮/字段/文案/60s timeout 不存在）。

- [ ] **Step 3: 实现 UI 收敛**

`types.ts` 的 `ApprovalProposalLike` 增加：

```ts
  timeoutMs?: number;
  capability?: string;
  resourceKind?: string;
  memoryEligible?: 'session-shell' | 'session-tool' | null;
  highRiskCategory?: string;
```

`present.ts`：

```ts
export type ApprovalViewModel = {
  title: string;
  subtitle: string | null;
  highRiskCategory: string | null;
  preview: { kind: ApprovalPreviewKind | 'none'; lines: string[]; visibleLines: string[]; hiddenCount: number };
  chrome: { mode: 'panel' | 'modal'; showRisk: boolean; showCountdown: boolean; showNote: boolean };
  actions: {
    reject: '拒绝';
    allow: '允许';
    allowOnce: string;
    confirmAllow: '再次确认允许';
    session: string | null;
    trustDir: string | null;
  };
};

export const HIGH_RISK_WARNING_COPY =
  '高风险操作，可能影响应用数据/系统/凭据，每次都会再次询问';

export function present(proposal: unknown): ApprovalViewModel {
  const rec = recordOf(proposal);
  const highRisk = rec.risk === 'high-risk';
  const capability = typeof rec.capability === 'string' ? rec.capability : '';
  const resourceKind = typeof rec.resourceKind === 'string' ? rec.resourceKind : '';
  const memoryEligible = rec.memoryEligible === 'session-shell' || rec.memoryEligible === 'session-tool'
    ? rec.memoryEligible : null;
  const kind = previewKind(rec.preview);
  const lines = kind === 'none' ? [] : previewLines(rec.preview);
  const externalPathWrite = !highRisk && capability === 'fs.write' && resourceKind === 'path';
  const session = !highRisk && memoryEligible === 'session-shell'
    ? '本会话允许普通 Shell'
    : !highRisk && memoryEligible === 'session-tool'
      ? '本会话允许此工具'
      : null;
  const trustDir = externalPathWrite && memoryEligible === null ? '信任此目录' : null;
  return {
    title: (typeof rec.summary === 'string' ? rec.summary : '').trim() || '需要你确认',
    subtitle: highRisk ? HIGH_RISK_WARNING_COPY : null,
    highRiskCategory: typeof rec.highRiskCategory === 'string' ? rec.highRiskCategory : null,
    preview: {
      kind, lines,
      visibleLines: lines.slice(0, PREVIEW_VISIBLE_LINES),
      hiddenCount: Math.max(0, lines.length - PREVIEW_VISIBLE_LINES),
    },
    chrome: { mode: highRisk ? 'modal' : 'panel', showRisk: highRisk, showCountdown: highRisk, showNote: highRisk },
    actions: {
      reject: '拒绝',
      allow: '允许',
      allowOnce: highRisk ? '允许' : session ? '允许一次' : trustDir ? '仅本次' : '允许',
      confirmAllow: '再次确认允许',
      session,
      trustDir,
    },
  };
}
```

`ApprovalCard.tsx`：

```tsx
import { useEffect, useState } from 'react';
import { Button } from '@sparkii/ui';
import { payloadSummary, type ApprovalProposalLike } from './types.js';
import { present } from './present.js';
import { ApprovalPreviewBlock } from './ApprovalPreviewBlock.js';
import { useApprovalInbox } from './ApprovalInbox.js';

export interface ApprovalCardProps {
  proposal: ApprovalProposalLike;
  onDecide?(id: string, approved: boolean, note?: string, scope?: 'once' | 'session' | 'trust-dir'): void;
  claimOnMount?: boolean;
}

function ClaimingApprovalCard({ proposal }: { proposal: ApprovalProposalLike }) {
  const { claim, release, decide } = useApprovalInbox();
  useEffect(() => {
    claim(proposal.id);
    return () => release(proposal.id);
  }, [proposal.id, claim, release]);
  return <ApprovalCard proposal={proposal} onDecide={(id, ok, note, scope) => { void decide(id, ok, note, scope); }} />;
}

export function ApprovalCard({ proposal, onDecide, claimOnMount = false }: ApprovalCardProps) {
  if (claimOnMount) return <ClaimingApprovalCard proposal={proposal} />;
  const vm = present(proposal);
  const [showPayload, setShowPayload] = useState(false);
  const decide = onDecide ?? (() => undefined);
  return (
    <div className="ui-approval-queue-item" data-testid="approval-queue-item">
      <div className="ui-approval-queue-item-head">
        <div className="ui-approval-queue-item-title"><b>{vm.title}</b></div>
        {proposal.targetSystem === 'platform:process.exec' && (
          <div className="ui-approval-queue-item-subtitle">宿主执行，非沙箱</div>
        )}
      </div>
      <ApprovalPreviewBlock preview={vm.preview} />
      <button type="button" className="ui-btn ui-btn--sm ui-approval-queue-toggle" onClick={() => setShowPayload((v) => !v)}>
        技术细节 {showPayload ? '▾' : '▸'}
      </button>
      {showPayload && <div className="ui-approval-queue-payload"><pre className="ui-payload">{payloadSummary(proposal.payload)}</pre></div>}
      <div className="ui-panel-actions">
        <Button className="ui-panel-action" onClick={() => decide(proposal.id, false)}>{vm.actions.reject}</Button>
        {vm.actions.session && (
          <Button className="ui-panel-action" onClick={() => decide(proposal.id, true, undefined, 'session')}>
            {vm.actions.session}
          </Button>
        )}
        {vm.actions.trustDir && (
          <Button className="ui-panel-action" onClick={() => decide(proposal.id, true, undefined, 'trust-dir')}>
            {vm.actions.trustDir}
          </Button>
        )}
        <Button variant="primary" className="ui-panel-action" onClick={() => decide(proposal.id, true, undefined, 'once')}>
          {vm.actions.allowOnce}
        </Button>
      </div>
    </div>
  );
}
```

`HighRiskApprovalDialog.tsx`（删除 `timeoutMs = 120000` Props 默认值，保留原有 Modal/Button/TextArea 结构）：

```tsx
import { useState } from 'react';
import { DEFAULT_APPROVAL_TIMEOUT_MS } from '@sparkii/approval';
import { Button, Countdown, Modal, RiskBadge, TextArea } from '@sparkii/ui';
import { payloadSummary } from './types.js';
import { present } from './present.js';
import { ApprovalPreviewBlock } from './ApprovalPreviewBlock.js';
import { useApprovalInbox } from './ApprovalInbox.js';

export function HighRiskApprovalDialog() {
  const { proposals, decide } = useApprovalInbox();
  const proposal = [...proposals.values()].find((p) => p.risk === 'high-risk');
  const [note, setNote] = useState('');
  const [showPayload, setShowPayload] = useState(false);
  const [armed, setArmed] = useState(false);

  if (!proposal) return null;

  const vm = present(proposal);
  const timeoutMs = proposal.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  const approve = () => {
    if (!armed) { setArmed(true); return; }
    void decide(proposal.id, true, note, 'once');
  };

  return (
    <Modal open title={vm.title} onClose={() => {}}>
      <div className="ui-kv">
        {vm.subtitle && <div role="alert">{vm.subtitle}</div>}
        {vm.chrome.showRisk && <RiskBadge risk={proposal.risk} />}
        {vm.chrome.showCountdown && (
          <> · 剩余 <Countdown until={proposal.createdAt + timeoutMs} className="ui-countdown" /></>
        )}
      </div>
      <ApprovalPreviewBlock preview={vm.preview} />
      <div className="ui-panel-block">
        <Button size="sm" onClick={() => setShowPayload((v) => !v)}>技术细节 {showPayload ? '▾' : '▸'}</Button>
        {showPayload && <pre className="ui-payload">{payloadSummary(proposal.payload)}</pre>}
      </div>
      {vm.chrome.showNote && (
        <TextArea rows={2} placeholder="审批意见（可选）" value={note} onChange={(e) => setNote(e.target.value)} />
      )}
      <div className="ui-panel-actions">
        <Button className="ui-panel-action" onClick={() => void decide(proposal.id, false, note)}>{vm.actions.reject}</Button>
        <Button variant="primary" className="ui-panel-action" onClick={approve}>
          {armed ? vm.actions.confirmAllow : vm.actions.allow}
        </Button>
      </div>
      <div className="ui-muted ui-panel-hint">超时自动拒绝 · 拒绝即不写</div>
    </Modal>
  );
}
```

`ApprovalInbox.tsx`：`InboxValue.decide`、`decide` 回调与 `useSessionApprovals` 里的 scope 类型改为 `'once' | 'session' | 'trust-dir'`；`isPendingProposal` 保持现有字段校验（新字段可选，兼容旧 event）。`ApprovalDrawer` 不需改动（继续用同一 `ApprovalCard`）。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run apps/desktop/test/approval-present.test.ts apps/desktop/test/approval-inbox.test.tsx apps/desktop/test/approval-trust.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/src/trust/types.ts apps/desktop/src/trust/present.ts apps/desktop/src/trust/ApprovalCard.tsx apps/desktop/src/trust/HighRiskApprovalDialog.tsx apps/desktop/src/trust/ApprovalInbox.tsx apps/desktop/test/approval-present.test.ts apps/desktop/test/approval-inbox.test.tsx apps/desktop/test/approval-trust.test.tsx
git commit -m "feat(ui): converge approval cards, high-risk dialog and profile timeout countdown"
```

---

## Task 15: 设置页「权限与审批」`SettingsPermissionsPane` + SettingsView 接线

**Files:**
- Create: `apps/desktop/src/shell/SettingsPermissionsPane.tsx`
- Modify: `apps/desktop/src/shell/SettingsView.tsx:85-150,173-200,760-885`
- Modify: `apps/desktop/electron/preload/api-types.ts`（Task 12 已加类型，确认 `SettingsApi` 可选方法声明）
- Test: `apps/desktop/test/settings-permissions-pane.test.tsx`
- Test: `apps/desktop/test/settings-redesign.test.tsx`（导航断言更新）

**Interfaces:**
- Consumes: `sparkii:listTrustedDirs` / `sparkii:addTrustedDir` / `sparkii:removeTrustedDir` / `chooseWorkspace`（Task 11/12）。
- Produces:
  - `SettingsApi` 增加可选 `listTrustedDirs?(): Promise<TrustedDirView[]>`, `addTrustedDir?(path: string): Promise<{ ok: true; entry: TrustedDirView } | { ok: false; error: { code: string; message: string } }>`, `removeTrustedDir?(path: string): Promise<{ ok: boolean }>`, `chooseWorkspace?(opts?: { defaultPath?: string }): Promise<{ path?: string }>`
  - `SettingsPermissionsPane({ api }: { api?: SettingsApi })`：加载/展示信任目录列表，添加（先 `chooseWorkspace` 选目录再 `addTrustedDir`），撤销（`removeTrustedDir`），错误消息（`error.message`），加载/空态。
  - `PANE_GROUPS` 的「运行」组加入 `'permissions'`；`PANE_LABELS.permissions = '权限与审批'`；渲染 `<SettingsPermissionsPane api={api} />`。

- [ ] **Step 1: 写失败测试 `apps/desktop/test/settings-permissions-pane.test.tsx`**

```tsx
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsPermissionsPane } from '../src/shell/SettingsPermissionsPane.js';

afterEach(cleanup);

function api(trusted = [{ path: 'C:/projects/a', addedAt: 1, source: 'settings' }]) {
  return {
    listTrustedDirs: vi.fn(async () => trusted),
    addTrustedDir: vi.fn(async (path: string) => ({ ok: true as const, entry: { path, addedAt: 2, source: 'settings' as const } })),
    removeTrustedDir: vi.fn(async () => ({ ok: true })),
    chooseWorkspace: vi.fn(async () => ({ path: 'C:/projects/b' })),
  };
}

describe('SettingsPermissionsPane', () => {
  it('lists trusted dirs and revokes one immediately', async () => {
    const a = api();
    render(<SettingsPermissionsPane api={a} />);
    expect(await screen.findByText('C:/projects/a')).toBeTruthy();
    fireEvent.click(screen.getByText('撤销'));
    await waitFor(() => expect(a.removeTrustedDir).toHaveBeenCalledWith('C:/projects/a'));
    expect(screen.queryByText('C:/projects/a')).toBeNull();
  });

  it('adds a directory via folder chooser and shows validation errors', async () => {
    const a = api([]);
    a.addTrustedDir.mockResolvedValueOnce({ ok: false, error: { code: 'HIGH_RISK_ROOT', message: '高危目录不能加入信任目录' } });
    render(<SettingsPermissionsPane api={a} />);
    fireEvent.click(await screen.findByText('添加信任目录'));
    await waitFor(() => expect(a.chooseWorkspace).toHaveBeenCalled());
    expect(a.addTrustedDir).toHaveBeenCalledWith('C:/projects/b');
    expect(await screen.findByText('高危目录不能加入信任目录')).toBeTruthy();
  });

  it('renders the empty state', async () => {
    render(<SettingsPermissionsPane api={api([])} />);
    expect(await screen.findByText('还没有信任目录')).toBeTruthy();
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run apps/desktop/test/settings-permissions-pane.test.tsx`
Expected: FAIL（组件不存在）。

- [ ] **Step 3: 实现组件与设置导航**

`SettingsPermissionsPane.tsx`：

```tsx
import { useCallback, useEffect, useState } from 'react';
import { Button, EmptyState, SettingsSection } from '@sparkii/ui';
import type { SettingsApi } from './SettingsView.js';
import type { TrustedDirView } from '../../electron/preload/api-types.js';

export function SettingsPermissionsPane({ api }: { api?: SettingsApi }) {
  const [entries, setEntries] = useState<TrustedDirView[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    if (!api?.listTrustedDirs) { setEntries([]); setLoading(false); return; }
    try {
      setEntries(await api.listTrustedDirs());
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { void refresh(); }, [refresh]);

  const add = async () => {
    if (!api?.chooseWorkspace || !api.addTrustedDir) {
      setError('当前环境不支持添加信任目录');
      return;
    }
    try {
      const chosen = await api.chooseWorkspace();
      if (!chosen.path) return;
      const result = await api.addTrustedDir(chosen.path);
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setError('');
      setEntries((prev) => [...prev, result.entry]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const remove = async (path: string) => {
    if (!api?.removeTrustedDir) return;
    const result = await api.removeTrustedDir(path);
    if (!result.ok) {
      setError('撤销失败');
      return;
    }
    setEntries((prev) => prev.filter((entry) => entry.path !== path));
    setError('');
  };

  return (
    <SettingsSection title="权限与审批" description="已信任的目录在此目录内读写不再逐次确认；高危目录永远不能加入信任目录。">
      <div className="settings-permissions-actions">
        <Button onClick={() => { void add(); }}>添加信任目录</Button>
      </div>
      {error && <p role="alert" className="ui-error">{error}</p>}
      {loading ? null : entries.length === 0 ? (
        <EmptyState title="还没有信任目录" description="外部目录审批时可选「信任此目录」，或在此手动添加。" />
      ) : (
        <ul className="settings-permissions-list">
          {entries.map((entry) => (
            <li key={entry.path} className="settings-permissions-row" data-testid="trusted-dir-row">
              <span className="settings-permissions-path">{entry.path}</span>
              <Button size="sm" onClick={() => { void remove(entry.path); }}>撤销</Button>
            </li>
          ))}
        </ul>
      )}
    </SettingsSection>
  );
}
```

`SettingsView.tsx`（在现有 `../../electron/preload/api-types.js` 类型导入中加入 `TrustedDirView`）：

```ts
import { SettingsPermissionsPane } from './SettingsPermissionsPane.js';

export interface SettingsApi {
  // ...现有方法...
  listTrustedDirs?: () => Promise<TrustedDirView[]>;
  addTrustedDir?: (path: string) => Promise<{ ok: true; entry: TrustedDirView } | { ok: false; error: { code: string; message: string } }>;
  removeTrustedDir?: (path: string) => Promise<{ ok: boolean }>;
  chooseWorkspace?: (opts?: { defaultPath?: string }) => Promise<{ path?: string }>;
}

const PANE_GROUPS = [
  { label: '账号与平台', panes: ['account'] as const },
  { label: '模型与知识', panes: ['llm', 'knowledge', 'memory', 'documentParse'] as const },
  { label: '运行', panes: ['runtime', 'skills', 'permissions'] as const },
  { label: '记录与更新', panes: ['audit', 'update'] as const },
  { label: '外观与关于', panes: ['appearance', 'about'] as const },
];

const PANE_LABELS: Record<Pane, string> = {
  // ...现有标签...
  permissions: '权限与审批',
};

// render 区：
{pane === 'permissions' && <SettingsPermissionsPane api={api} />}
```

`settings-redesign.test.tsx` 的「删除假控件」用例保留不出现旧「审批与安全」页名称，同时补充新导航项「权限与审批」可见断言。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run apps/desktop/test/settings-permissions-pane.test.tsx apps/desktop/test/settings-redesign.test.tsx apps/desktop/test/settings-view.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add apps/desktop/src/shell/SettingsPermissionsPane.tsx apps/desktop/src/shell/SettingsView.tsx apps/desktop/electron/preload/api-types.ts apps/desktop/test/settings-permissions-pane.test.tsx apps/desktop/test/settings-redesign.test.tsx
git commit -m "feat(ui): add trusted directories settings pane"
```

---

## Task 16: 撤 permissionMode / reviewer / 死配置（含 profile schema、设置、IPC、UI 选择器与提示词）

**Files:**
- Delete: `apps/desktop/src/trust/PermissionModeSelect.tsx`
- Delete: `apps/desktop/electron/main/security/shell-reviewer.ts`
- Delete: `apps/desktop/electron/main/security/reviewer-policy.ts`
- Delete: `apps/desktop/electron/main/security/session-permission-mode.ts`
- Delete: `apps/desktop/electron/main/security/shell-grant-store.ts`
- Delete: `packages/approval/src/security/permission-mode.ts`
- Delete: `packages/approval/src/security/reviewer.ts`
- Delete tests: `apps/desktop/test/shell-reviewer.test.ts`、`apps/desktop/test/session-permission-mode.test.ts`、`apps/desktop/test/shell-grant-store.test.ts`、`apps/desktop/test/permission-mode-ui.test.tsx`、`packages/approval/test/permission-mode.test.ts`、`packages/approval/test/reviewer-contract.test.ts`
- Modify: `packages/approval/src/security/types.ts:66-93`（`PlatformProfilePolicy` 精简）
- Modify: `packages/approval/src/security/index.ts`（删除 permission-mode/reviewer 导出）
- Modify: `packages/config/src/{types.ts:46-62,schema.ts:54-82}`
- Modify: `packages/config/test/approval-policy.test.ts`
- Modify: `apps/desktop/electron/main/security/profile-policy.ts:1-91`
- Modify: `apps/desktop/electron/main/security/task-grant-factory.ts:128-145`（permissionMode 强制 `ask`）
- Modify: `apps/desktop/electron/main/settings.ts:12-150`
- Verify/Modify: `apps/desktop/electron/main/ipc.ts`（Task 12 已删 mode handler/导入/reviewer 状态/shellGrants/userTaskBySession，本任务只需 rg 确认清零，无需再改 ipc.ts）
- Modify: `apps/desktop/test/ipc.test.ts:26,7397,7811-7905,7955,7994,7020-7131`（ShellGrantStore import/helper、R8 shell grant 断言、permission mode IPC 用例）
- Modify: `apps/desktop/electron/preload/{api-types.ts:714-720,api.ts:37-38}`
- Modify: `apps/desktop/src/types/sparkii-api.ts:1-20`
- Modify: `apps/desktop/src/{App.tsx:12,201-223,surface/standard-chat.tsx:5,265,616,938}`
- Modify: `apps/desktop/agents/bid-writing/surface/index.tsx:120-132,3913`
- Modify: `apps/desktop/agents/general/agent/prompts/system.md:7`
- Modify: 逐文件改写以下 6 个 profile 配置（删除 `autoApprove`/`highRiskDoubleConfirm`/`defaultPermissionMode`/`allowedPermissionModes`/`workspaceBoundary`/`mode`，否则 Step 4 的 `rg` 无输出会失败）：`apps/desktop/agents/general/security/approval.yaml`、`apps/desktop/agents/bid-writing/security/approval.yaml`、`apps/desktop/agents/contract-review/security/approval.yaml`、`apps/desktop/agents/procurement-review/security/approval.yaml`、`apps/desktop/agents/knowledge-qa/security/approval.yaml`、`apps/desktop/agents/tender-radar/security/approval.yaml`（即 `apps/desktop/agents/*/security/approval.yaml`）
- Modify tests: `apps/desktop/test/{profile-policy,bid-writing-profile,permission-mode-conformance,runtime-assemble,ipc,account-logout-entry,app-bid-new-conversation,app-general,app-knowledge,app-surface-crash,app-workflow,approval-shell,chat-detail-level-menu,chat-send-feedback,chat-stream-perf,contract-surface,model-capability-warning}.test.{ts,tsx}`

**Interfaces:**
- Consumes: Task 5 policy 不再读取旧字段；Task 9 router 已无 reviewer/shellGrants；Task 12 ipc 已移除 reviewer 状态。
- Produces:
  - `ApprovalPolicy = { requireApproval: string[]; timeoutMs: number }`（旧 YAML 字段被 Zod strip 忽略，缺省 `requireApproval: []`, `timeoutMs: 300_000`；非正 timeout 仍拒绝）。
  - `PlatformProfilePolicy = { requireApproval?: string[]; timeoutMs?: number }`。
  - `normalizeProfilePolicy(policy, descriptors)` 返回 `{ requireApproval: string[], timeoutMs: number }`（未知项仍 fail closed）。
  - `TaskGrant.permissionMode` 恒为 `'ask'`（保留字段兼容 DB/旧测试，但无决策作用）。
  - IPC 移除 `sparkii:getPermissionModeState` / `sparkii:setChatPermissionMode`；preload/SparkiiApi 移除对应方法与 `PermissionModeState` 导出（除历史数据结构不再引用）。
  - 通用智能体 prompt 删除 Ask/Auto review/Reviewer 描述，改为：工作区免审；未授权外部写一次确认（拒绝/仅本次/信任此目录）；高危每次二次确认；安全只读命令自动放行，其余命令询问或高危确认，shell 非沙箱。

- [ ] **Step 1: 写失败测试（重写配置与 profile 测试）**

`packages/config/test/approval-policy.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import { parseApprovalPolicy } from '../src/schema.js';

describe('approval policy schema (P0)', () => {
  it('ignores legacy fields and defaults missing ones', () => {
    expect(parseApprovalPolicy({
      autoApprove: ['fs.read'], requireApproval: [], timeoutMs: 300000,
      highRiskDoubleConfirm: true, defaultPermissionMode: 'auto_review',
      allowedPermissionModes: ['ask', 'auto_review'], workspaceBoundary: 'strict', mode: 'strict',
    })).toEqual({ requireApproval: [], timeoutMs: 300000 });
    expect(parseApprovalPolicy({})).toEqual({ requireApproval: [], timeoutMs: 300_000 });
  });
  it('rejects a non-positive timeout', () => {
    expect(() => parseApprovalPolicy({ requireApproval: [], timeoutMs: 0 })).toThrow();
  });
  it('keeps requireApproval entries for the profile normalizer to validate', () => {
    expect(parseApprovalPolicy({ requireApproval: ['report.export'], timeoutMs: 60_000 }))
      .toEqual({ requireApproval: ['report.export'], timeoutMs: 60_000 });
  });
});
```

`apps/desktop/test/profile-policy.test.ts`：

```ts
it('normalizes only requireApproval and timeoutMs, ignoring retired fields', () => {
  expect(normalizeProfilePolicy({
    requireApproval: ['report.export'], timeoutMs: 300_000,
    highRiskDoubleConfirm: false, autoApprove: ['fs.read'],
    defaultPermissionMode: 'auto_review', allowedPermissionModes: ['ask', 'auto_review'],
    workspaceBoundary: 'strict',
  }, DEFAULT_TOOL_DESCRIPTORS)).toEqual({
    requireApproval: ['report.export'], timeoutMs: 300_000,
  });
});
it('still rejects unknown approval entries', () => {
  expect(() => normalizeProfilePolicy({ requireApproval: ['unknown.tool'], timeoutMs: 10_000 }, DEFAULT_TOOL_DESCRIPTORS))
    .toThrow(ProfilePolicyError);
});
```

`apps/desktop/test/permission-mode-conformance.test.ts` 重写为：

```ts
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadProfile } from '@sparkii/config';

const AGENTS = ['general', 'contract-review', 'procurement-review', 'knowledge-qa'] as const;
const agentDir = (id: string) => join(process.cwd(), 'apps', 'desktop', 'agents', id);

describe.each(AGENTS)('%s approval.yaml uses only P0 keys', (agentId) => {
  it('parses legacy YAML into only requireApproval and timeoutMs', async () => {
    const profile = await loadProfile(agentDir(agentId), { allowUnsigned: true });
    expect(Object.keys(profile.security.approval).sort()).toEqual(['requireApproval', 'timeoutMs']);
  });
});

describe('dead permission-mode / reviewer code is gone', () => {
  it('does not ship reviewer, mode select, or shell grant store modules', () => {
    for (const relative of [
      'apps/desktop/electron/main/security/shell-reviewer.ts',
      'apps/desktop/electron/main/security/reviewer-policy.ts',
      'apps/desktop/electron/main/security/session-permission-mode.ts',
      'apps/desktop/electron/main/security/shell-grant-store.ts',
      'apps/desktop/src/trust/PermissionModeSelect.tsx',
    ]) expect(existsSync(resolve(process.cwd(), relative)), relative).toBe(false);
  });
});

describe('general prompt states the P0 rules', () => {
  const prompt = readFileSync(resolve(process.cwd(), 'apps/desktop/agents/general/agent/prompts/system.md'), 'utf8');
  it('describes workspace direct CRUD, external write confirmation, high-risk confirmation and shell non-sandbox', () => {
    expect(prompt).toContain('Workspace 内普通文件操作直接执行');
    expect(prompt).toContain('未授权外部目录写会弹出一次确认');
    expect(prompt).toContain('高危目录每次都会再次询问');
    expect(prompt).toContain('Shell 不是沙箱');
    expect(prompt).not.toMatch(/Auto review|独立 Reviewer|允许一次或当前任务/);
  });
});
```

`apps/desktop/test/settings-store.test.ts` 新增：

```ts
it('drops retired approval settings on load and save', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'sparkii-settings-'));
  dir = dataDir;
  await writeFile(join(dataDir, 'settings.json'), JSON.stringify({
    approvalTimeoutMs: 5000,
    permissionModes: { reviewer: { provider: 'x' } },
    approvalTrustedDirs: [{ path: 'C:/projects/a', addedAt: 1, source: 'settings' }],
  }));
  const loaded = await loadSettings(dataDir);
  expect(loaded).not.toHaveProperty('approvalTimeoutMs');
  expect(loaded).not.toHaveProperty('permissionModes');
  expect(loaded.approvalTrustedDirs).toHaveLength(1);
  await updateSettings(dataDir, (current) => current);
  const onDisk = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8'));
  expect(onDisk).not.toHaveProperty('approvalTimeoutMs');
  expect(onDisk).not.toHaveProperty('permissionModes');
  expect(onDisk.approvalTrustedDirs).toHaveLength(1);
});
// settings-store.test.ts 顶部已有 mkdtemp/readFile/tmpdir/join/loadSettings/updateSettings；只需把 writeFile 加进 node:fs/promises 的 import。
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/config/test/approval-policy.test.ts apps/desktop/test/profile-policy.test.ts apps/desktop/test/permission-mode-conformance.test.ts`
Expected: FAIL（旧 schema/类型/代码仍存在，prompt 文案不匹配）。

- [ ] **Step 3: 删除旧代码并精简配置**

删除命令：

```bash
git rm apps/desktop/src/trust/PermissionModeSelect.tsx \
  apps/desktop/electron/main/security/shell-reviewer.ts \
  apps/desktop/electron/main/security/reviewer-policy.ts \
  apps/desktop/electron/main/security/session-permission-mode.ts \
  apps/desktop/electron/main/security/shell-grant-store.ts \
  packages/approval/src/security/permission-mode.ts \
  packages/approval/src/security/reviewer.ts \
  apps/desktop/test/shell-reviewer.test.ts \
  apps/desktop/test/session-permission-mode.test.ts \
  apps/desktop/test/shell-grant-store.test.ts \
  apps/desktop/test/permission-mode-ui.test.tsx \
  packages/approval/test/permission-mode.test.ts \
  packages/approval/test/reviewer-contract.test.ts
```

`packages/approval/src/security/index.ts` 删除 `./permission-mode.js` 与 `./reviewer.js` 导出；`packages/approval/src/security/types.ts`：

```ts
export interface PlatformProfilePolicy {
  requireApproval?: string[];
  timeoutMs?: number;
}
```

同时把 `apps/desktop/electron/main/ipc.ts` 的 `profilePolicyOf` fallback 从 `{ defaultPermissionMode:'ask', allowedPermissionModes:['ask'], requireApproval: [], timeoutMs: 300_000 }` 改为 `{ requireApproval: [], timeoutMs: 300_000 }`（新类型删除旧字段）。

（`PlatformPermissionMode` / `TaskGrant.permissionMode` 保留类型兼容旧数据，但不再参与决策；`createTaskGrant` 返回 `permissionMode: 'ask'`，忽略输入值。）

`packages/config/src/types.ts`：

```ts
export interface ApprovalPolicy {
  requireApproval: string[];
  timeoutMs: number;
}
```

`packages/config/src/schema.ts`：

```ts
export const approvalPolicySchema = z.object({
  requireApproval: z.array(z.string()).default([]),
  timeoutMs: z.number().positive().default(300_000),
});

export function parseApprovalPolicy(raw: unknown): ApprovalPolicy {
  const value = approvalPolicySchema.parse(raw ?? {});
  return { requireApproval: value.requireApproval, timeoutMs: value.timeoutMs };
}
```

（删除 `permissionModeSchema` 与旧字段；Zod 默认 strip 不再拒绝未知旧字段。）

`apps/desktop/electron/main/security/profile-policy.ts` 精简为：

```ts
import type { ApprovalPolicy } from '@sparkii/config';
import type { CapabilityKind, PlatformProfilePolicy } from '@sparkii/approval';
import type { NormalizedToolDescriptor } from './action-normalizer.js';

const CAPABILITIES = new Set<CapabilityKind>([
  'fs.read', 'fs.write', 'process.exec', 'net.connect', 'connector.invoke', 'task.delegate',
]);

export class ProfilePolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfilePolicyError';
  }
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

export function normalizeProfilePolicy(
  policy: ApprovalPolicy & Record<string, unknown>,
  descriptors: NormalizedToolDescriptor[],
): PlatformProfilePolicy {
  if (!Number.isFinite(policy.timeoutMs) || policy.timeoutMs <= 0) {
    throw new ProfilePolicyError('approval timeout must be positive');
  }
  const tools = new Map(descriptors.map((d) => [d.toolName.toLowerCase(), d.toolName]));
  return {
    requireApproval: normalizeEntries(policy.requireApproval, 'requireApproval', tools),
    timeoutMs: policy.timeoutMs,
  };
}
```

`settings.ts`：删除 `approvalTimeoutMs`、`permissionModes`、`ReviewerConfig`、`REVIEWER_DEFAULT_TIMEOUT_MS`、`REVIEWER_DEFAULT_IDLE_MS`、`resolveReviewerConfig` 与 `SHELL_REVIEWER_POLICY_VERSION` 导入；`normalizeSettings` 兼容旧键（读取忽略、下次保存移除）：

```ts
function normalizeSettings(settings: AppSettings): AppSettings {
  const {
    approvalTimeoutMs: _approvalTimeoutMs,
    permissionModes: _permissionModes,
    ...rest
  } = settings as AppSettings & { approvalTimeoutMs?: unknown; permissionModes?: unknown };
  return rest.providers
    ? { ...rest, providers: rest.providers.map(normalizeCustomProvider) }
    : rest;
}
```

（`AppSettings` 中删除 `approvalTimeoutMs`/`permissionModes` 字段；保留 `approvalTrustedDirs`。注意上面类型转换只是为了让旧 JSON 可被解构，可在 `AppSettings` 中删字段后改为 `Record<string, unknown>` 形式。）

`ipc.ts`：两个 mode handler（`getPermissionModeState`/`setChatPermissionMode`）与 `resolveSessionPermissionMode`/`resolvePermissionMode`/`PlatformPermissionMode`/`REVIEWER_USER_TASK_LIMIT`/`ShellGrantStore` 导入已在 Task 12 删除；本任务确认无残留（含 `permission-mode.changed` 实现），`startSessionTask`（919-924）与草稿 `createSession`（2755-2775）保持常量 `permissionMode: 'ask'`；随后删 `preload/api-types.ts`/`api.ts`/`SparkiiApi` 的 mode 方法并删 UI 选择器/配置。运行以下清零检查：

```bash
rg -n "resolveSessionPermissionMode|REVIEWER_USER_TASK_LIMIT|shellGrants|resolvePermissionMode|PlatformPermissionMode|getPermissionModeState|setChatPermissionMode|userTaskBySession" apps/desktop/electron/main
```
Expected: 无输出（0 条）。

`apps/desktop/test/ipc.test.ts`（具体改法）：
0. 先 `rg -n "security:\s*\{" apps/desktop/test/ipc.test.ts` 找出全部 security 桩（已知：:1983、:2669、:6573、:6709、:6972、:7868、:8051、:8139、:8885 等）；凡可能进入 `actionRouter` ask 分支的对象都必须有 `approvalMemory` 对象/`createSessionApprovalMemory()`（否则普通 shell/外部写 ask 时 `options.approvalMemory.allowsShell` 抛错）；不进入 ask 的桩也建议补上以保一致。
1. 删除 `:26` 的 `import { ShellGrantStore } from '../electron/main/security/shell-grant-store.js';`。
2. `bindingRuntime({ shellGrants?: ShellGrantStore })`（:7397）删除 `shellGrants` 参数；`exportRuntime(clientOverride?, shellGrants?)`（:7811）改为 `exportRuntime(clientOverride?: any)`；删除 `shellGrants` 传参与返回字段；安全桩（:7868）用 `approvalMemory: { allowsShell: () => false, grantShell: vi.fn(), allowsTool: () => false, grantTool: vi.fn(), clearSession: vi.fn(), clear: vi.fn() }` 替代 `shellGrants`，删除 `reviewer: { cancel: ... }`；`profilePolicies` 夹具可保留 `{ requireApproval: [], timeoutMs: 300_000 }`。
3. R8 归属用例（:7892-7898、:7955、:7994）：删除 `const shellGrants = new ShellGrantStore(); grantSpy/allowsSpy`、`shellGrants.grant(taskBC!, ...)` 与 `expect(grantSpy/allowsSpy/shellGrants.allows...)` 断言行；改为 `const h = await exportRuntime(client);`（保留 late action/proposal/connector 的 `ORIGIN_REQUIRED` 与未执行断言）。
4. 删除 permission mode IPC 用例（:7020-7131）：`reads the session permission mode...`、`writes the mode...`、`revokes the shell task grant...`、`R8 review runtime B8...`、`refuses a permission mode...`、`reports the reviewer...`、`does not expose the Reviewer...`；保留 `securityStub`（供后续 host-shell 用例）并删其 `withReviewer` 参数与 `if (options.withReviewer !== false) ...` 分支、`reviewerModel`/`reviewerPolicyVersion`/`shellGrants`/`reviewer` 字段，改加 `approvalMemory` 对象；若 `permissionRuntime` 在删除后无其他引用（`rg -n permissionRuntime apps/desktop/test/ipc.test.ts` 仅剩定义），一并删除。
5. 删除 `ipc.test.ts` 所有桩里的 `shellGrants`/`reviewer`/`reviewerModel`/`reviewerPolicyVersion` 字段（含 :1983、:2669、:6573、:6709、:6972、:7868、:8051、:8139、:8885 等），统一改用 `approvalMemory` 对象；带 `defaultPermissionMode` 的 `profilePolicies` Map 改为 `{ requireApproval: [], timeoutMs: 300_000 }`（若对应 case 仍走 router，需 `profilePolicyOf` fallback 已带齐字段）。
6. 所有会被 `actionRouter` 用到的 `security` 桩（`securityStub`、host-shell 用例、`exportRuntime`、`:8885` race 用例等）补 `approvalMemory: createSessionApprovalMemory()` 或等价对象 `{ allowsShell: () => false, grantShell: vi.fn(), allowsTool: () => false, grantTool: vi.fn(), clearSession: vi.fn(), clear: vi.fn() }`，并删除 `reviewer`/`reviewerModel`/`reviewerPolicyVersion` 字段。
7. 重写 host-shell 用例（:7133-7315）：去掉 `review`/`reviewer`；用例改为合法只读命令 `node --version`（Task 4 安全白名单自动 allow，不走人工/Reviewer），断言：
   ```ts
   const result = await onAction({ requestId: 'r1', toolName: 'bash', args: { command: 'node --version' } });
   expect(result).toMatchObject({ requestId: 'r1', status: 'executed', decision: { decision: 'allow', ruleId: 'shell.safe-command' } });
   expect(result.result).toMatchObject({ exitCode: 0, output: 'host-ok', executionBoundary: 'host', backend: 'host-git-bash' });
   expect(run).toHaveBeenCalledWith(expect.objectContaining({ workspaceRoot: 'C:/ws', command: 'node --version' }));
   expect(auditEvents).toContainEqual(expect.objectContaining({ action: 'action.executed' }));
   ```
   `liveGrant` 断言中的 `permissionMode` 改为 `'ask'`（Task 12 起 TaskGrant 恒为 ask），删除 `expect(review)...` 与 `reviewer.decision` 审计断言，删除 `sessions.create` 覆盖里的 `permissionMode: 'auto_review'`（或改为 `'ask'`）。

`preload/api-types.ts` 删除 `PermissionModeState` 接口与两方法；`preload/api.ts` 删除两条转发；`src/types/sparkii-api.ts` 删除 `PermissionModeState` 导入/引用。

`App.tsx`：删除 `PermissionModeProvider` 导入与 JSX 包裹；`standard-chat.tsx`：删除 `PermissionModeSelect`/`usePermissionMode` 导入、`permissionModeState`、`permissionMode: permissionModeState.mode` 传参与 `toolbarExtra` 中的 `<PermissionModeSelect />`；`bid-writing/surface/index.tsx` 删除 `BID_PERMISSION_MODE` 常量与 `permissionMode={BID_PERMISSION_MODE}` 传参。

`general/agent/prompts/system.md` 第 7 行替换为：

```text
权限规则：Workspace 内普通文件操作直接执行，不需要用户逐条确认；未授权外部目录写会弹出一次确认（拒绝 / 仅本次 / 信任此目录）；高危目录（应用数据、系统目录、启动项、shell 配置、凭据）每次都会再次询问，不能加入信任目录也不能本会话记忆；安全只读 Shell 命令自动放行，其余命令询问（git 系列不自动放行，危险命令高危确认或直接拒绝）；Shell 不是沙箱，Job Object 仅终止进程树，环境变量白名单只防密钥外泄，网络能力由宿主进程决定。
```

各 profile `security/approval.yaml` 只保留 `requireApproval` 与 `timeoutMs`（值不变；`tender-radar` 的 8 项与 `contract-review`/`procurement-review` 的 `report.export` 清空留 P0b）；重写 `bid-writing/security/approval.yaml` 注释：不再声称外部写被 deny，改为「外部写弹一次确认（拒绝/仅本次/信任此目录）；高危每次二次确认；`report.export` 真实链路 P0 不变、P0b 接入统一引擎」。

更新受影响测试 mock：删除上述测试文件中 `getPermissionModeState`/`setChatPermissionMode` 字段与方法（`rg -l "getPermissionModeState|setChatPermissionMode" apps/desktop/test` 逐个清理）；`ipc.test.ts` 按上面 1-5 改法执行；`runtime-assemble.test.ts` 删除 reviewer 相关 4 个用例与 `highRiskDoubleConfirm` 夹具字段；`approval-shell.test.tsx` 先在 Task 16 删两个 mode mock 字段（其 ApprovalCenter 用例在 Task 17 改写）。

- [ ] **Step 4: 跑测试与类型检查确认通过**

Run: `pnpm vitest run packages/config/test/approval-policy.test.ts apps/desktop/test/profile-policy.test.ts apps/desktop/test/bid-writing-profile.test.ts apps/desktop/test/permission-mode-conformance.test.ts apps/desktop/test/runtime-assemble.test.ts apps/desktop/test/settings-store.test.ts apps/desktop/test/ipc.test.ts`
Run: `pnpm --filter @sparkii/desktop typecheck`
Run: `rg -n "resolveSessionPermissionMode|REVIEWER_USER_TASK_LIMIT|shellGrants|resolvePermissionMode|PlatformPermissionMode" apps/desktop/electron/main apps/desktop/test/ipc.test.ts`
Run: `rg -n "highRiskDoubleConfirm|defaultPermissionMode|allowedPermissionModes|workspaceBoundary|autoApprove" apps packages --glob '!**/node_modules/**' --glob '!**/test/**' --glob '!docs/**'`
Run: `rg -n "highRiskDoubleConfirm|defaultPermissionMode|allowedPermissionModes|workspaceBoundary|autoApprove" apps/desktop/agents/*/security/approval.yaml`
Run: `rg -n "permissionRuntime|securityStub\(\{ withReviewer|reviewerModel|reviewerPolicyVersion" apps/desktop/test/ipc.test.ts`
Expected: 测试 PASS；`typecheck` 无 `PermissionMode`/`reviewer`/`shell-reviewer` 引用错误；四个 `rg` 均无输出（生产与 ipc.test 的 mode/ShellGrantStore/shellGrants/reviewer 残留已清；schema/类型/6 个 YAML 已清；`permissionRuntime` 已删且 `securityStub` 不再带 reviewer 字段/`withReviewer` 选项）。

- [ ] **Step 5: 提交**

```bash
git add -A
git commit -m "refactor: retire permission modes, reviewer and dead approval configuration"
```

---

## Task 17: 旧审批 entry 不渲染 + 删除重复 UI + HomeView/App 入口收口

**Files:**
- Modify: `packages/agent-host/src/session-catalog.ts:132-136`
- Modify: `apps/desktop/src/surface/normalize.ts:1-100`
- Modify: `apps/desktop/agents/general/surface/index.tsx:1-75`
- Modify: `apps/desktop/src/App.tsx:8,366-390,803-815,877,893-920`
- Modify: `apps/desktop/src/platform/HomeView.tsx:1-80,170-220`
- Delete: `apps/desktop/agents/general/surface/approval-timeline.ts`
- Delete: `apps/desktop/src/trust/ApprovalCenter.tsx`
- Delete: `apps/desktop/src/trust/InlineApprovalCard.tsx`
- Delete: `apps/desktop/src/approval/ApprovalDialog.tsx`
- Delete tests: `apps/desktop/test/approval-timeline.test.ts`、`apps/desktop/test/approval.test.tsx`
- Test: `packages/agent-host/test/session-catalog.test.ts`
- Test: `apps/desktop/test/surface-normalize.test.ts`
- Test: `apps/desktop/test/general-surface.test.tsx`
- Test: `apps/desktop/test/home-view.test.tsx`
- Test: `apps/desktop/test/approval-shell.test.tsx`

**Interfaces:**
- Consumes: `ApprovalCard` `claimOnMount`（Task 14）；`ApprovalInbox.useSessionApprovals`。
- Produces:
  - `readPiSessionEntries(filePath)` 过滤 `type==='custom'` 且 `customType` ∈ `{'approval_required','approval_resolved'}` 的条目。
  - `normalizeSessionEntries` / `applySurfaceEvent` 同样丢弃这两类 custom entry（不进入 `custom` 也不进入 chat projection）。
  - `GeneralAgentSurface` 不再调用 `applyApprovalStatus`；`waiting` 列表直接渲染 `<ApprovalCard proposal={p} claimOnMount />` 堆在会话上方；不再使用 `InlineApprovalCard`。
  - `HomeViewProps` 新增 `onOpenApprovals?(): void`，删除 `timeoutMs?`；待你处理区只保留「待你处理 N 项」入口按钮打开抽屉与队列项，不再渲染带倒计时/高风险徽标的 pending 列表。
  - `App.tsx` 不再渲染 `approvals` 页；`navigate('approvals')` 与无 session 的 `requestExport` 改为 `setDrawerDismissed(false)` 打开 `ApprovalDrawer`；删除 `ApprovalCenter` 导入与 `InlineApprovalCard`/`ApprovalDialog` 引用。

- [ ] **Step 1: 写失败测试**

`apps/desktop/test/approval-shell.test.tsx`：删除旧用例 `does not open the panel when 详情 is clicked on a high-risk item`（依赖 `ApprovalCenter` 的「审批中心/详情」），替换为：

```tsx
it('keeps only the high-risk modal when the approvals entry is clicked (no ApprovalCenter page)', async () => {
  const { channels } = makeApi();
  render(<App />);
  await screen.findByTestId('home-greeting');
  act(() => { channels['approval'](highProposal()); });
  expect(screen.getByRole('dialog', { name: '永久删除 reports/' })).toBeTruthy();
  // Shell 顶部「审批」入口改为打开抽屉；不再有 ApprovalCenter 页面。
  fireEvent.click(screen.getByRole('button', { name: /审批/ }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: '审批中心' })).toBeNull());
  expect(screen.queryByRole('dialog', { name: '需要你确认' })).toBeNull();
  expect(screen.getByRole('dialog', { name: '永久删除 reports/' })).toBeTruthy();
});

```

（`approval-shell.test.tsx` 顶部 `makeApi` 的 `getPermissionModeState`/`setChatPermissionMode` mock 字段在 Task 16 删除；顶部 `@testing-library/react` import 需补 `waitFor`：`import { render, screen, fireEvent, act, cleanup, within, waitFor } from '@testing-library/react';`。）

`packages/agent-host/test/session-catalog.test.ts` 新增：

```ts
it('filters legacy approval custom entries from readPiSessionEntries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sparkii-session-catalog-'));
  const file = join(dir, 's.jsonl');
  writeFileSync(file, [
    { type: 'session', id: 's1', version: 3 },
    { type: 'message', id: 'm1', message: { role: 'user', content: 'hi' } },
    { type: 'custom', id: 'c1', customType: 'approval_required', data: { requestId: 'r1', toolName: 'write' } },
    { type: 'custom', id: 'c2', customType: 'approval_resolved', data: { requestId: 'r1', status: 'approved' } },
    { type: 'custom', id: 'c3', customType: 'workflow_state', data: { stepId: 'report' } },
  ].map((e) => JSON.stringify(e)).join('\n'));
  const entries = readPiSessionEntries(file) as Array<Record<string, unknown>>;
  expect(entries.some((e) => e.type === 'custom' && String(e.customType).startsWith('approval_'))).toBe(false);
  expect(entries.some((e) => e.type === 'custom' && e.customType === 'workflow_state')).toBe(true);
});
```

`apps/desktop/test/surface-normalize.test.ts` 新增：

```ts
it('drops legacy approval custom rows instead of rendering pending approval cards', () => {
  const out = normalizeSessionEntries([
    { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'write', arguments: { path: 'a.ts' } }] } },
    { type: 'custom', id: 'e1', customType: 'approval_required', data: { requestId: 'r1', toolName: 'write', toolCallId: 'c1' } },
    { type: 'custom', id: 'e2', customType: 'approval_resolved', data: { requestId: 'r1', toolName: 'write', status: 'approved', toolCallId: 'c1' } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'write', content: [{ type: 'text', text: 'ok' }] } },
  ]);
  expect(out.some((e) => e.kind === 'custom' && e.customType.startsWith('approval_'))).toBe(false);
  const tool = out.find((e) => e.kind === 'tool') as any;
  expect(tool.awaitingApproval).toBeFalsy();
  expect(JSON.stringify(out)).not.toContain('等待审批');
});
```

`apps/desktop/test/general-surface.test.tsx`：现有 `renderGeneral`（约 51-68 行）已经用 `<ApprovalInboxProvider api={opts.api as any}>` 包裹 `GeneralAgentSurface`，新增用例直接复用，不得绕过 Provider（否则 `ApprovalCard claimOnMount` 的 `useApprovalInbox` 会抛错）。把旧的「projects approval_required onto the tool card」改为：

```tsx
it('does not project legacy approval_required onto the tool card', async () => {
  const api = makeApi();
  renderGeneral({
    api,
    entries: [
      { kind: 'tool', id: 't1', toolName: 'write', input: { path: 'a.ts' }, toolCallId: 'c1' },
      { kind: 'custom', id: 'e1', customType: 'approval_required', data: { requestId: 'r1', toolName: 'write', status: 'pending', toolCallId: 'c1' } },
    ],
  });
  await waitFor(() => expect(screen.queryByText(/等待审批/)).toBeNull());
});

it('renders a pending proposal with the shared ApprovalCard claimOnMount', async () => {
  const api = makeApi({
    listPendingApprovals: vi.fn().mockResolvedValue([{
      id: 'p1', requestId: 'r1', sessionId: 'g1', risk: 'write', status: 'pending',
      summary: '写入 a.ts', toolName: 'write', targetSystem: 'platform:fs.write', payload: {}, payloadHash: 'h',
      profileId: 'general', createdAt: Date.now(),
    }]),
  });
  renderGeneral({ api, entries: [] });
  expect(await screen.findByTestId('approval-queue-item')).toBeTruthy();
  expect(screen.getByText('写入 a.ts')).toBeTruthy();
});
```

`apps/desktop/test/home-view.test.tsx`：将 pending 列表断言改为入口按钮：

```tsx
it('shows a single pending entry that opens the approval drawer, not a second countdown list', async () => {
  const onOpenApprovals = vi.fn();
  renderHome({ pendingApprovals: PROPOSALS, onOpenApprovals });
  expect(screen.getByRole('button', { name: /待你处理/ }).textContent).toContain('待你处理');
  expect(document.querySelector('.home-countdown')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /待你处理/ }));
  expect(onOpenApprovals).toHaveBeenCalledTimes(1);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/agent-host/test/session-catalog.test.ts apps/desktop/test/surface-normalize.test.ts apps/desktop/test/general-surface.test.tsx apps/desktop/test/home-view.test.tsx`
Expected: FAIL（旧 entry 仍保留、旧 applyApprovalStatus 绑定、HomeView 仍渲染倒计时列表）。

- [ ] **Step 3: 实现过滤与 UI 清理**

`session-catalog.ts`：

```ts
const LEGACY_APPROVAL_CUSTOM_TYPES = new Set(['approval_required', 'approval_resolved']);

export function readPiSessionEntries(filePath: string): SessionEntry[] {
  const entries = parseSessionEntries(readFileSync(filePath, "utf8"));
  return entries.filter((entry): entry is SessionEntry => {
    if (entry.type === "session") return false;
    const rec = entry as { type?: unknown; customType?: unknown };
    if (rec.type === 'custom' && LEGACY_APPROVAL_CUSTOM_TYPES.has(String(rec.customType ?? ''))) {
      return false;
    }
    return true;
  });
}
```

`normalize.ts`：

```ts
const LEGACY_APPROVAL_CUSTOM_TYPES = new Set(['approval_required', 'approval_resolved']);

function isLegacyApprovalEntry(raw: unknown): boolean {
  const rec = asRecord(raw);
  const entry = rec.type === 'entry_appended' ? asRecord(rec.entry) : rec;
  return entry.type === 'custom'
    && LEGACY_APPROVAL_CUSTOM_TYPES.has(String(entry.customType ?? ''));
}

// normalizeSessionEntries 循环替换为：
for (const e of entries) {
  if (isLegacyApprovalEntry(e)) continue;
  const c = customFrom(e);
  if (c) {
    flushChat();
    out.push(c);
  } else {
    chatBuf.push(e);
  }
}

// applySurfaceEvent 开头新增过滤，保留其余主体：
export function applySurfaceEvent(entries: SessionEntry[], ev: unknown): SessionEntry[] {
  if (isLegacyApprovalEntry(ev)) return entries;
  const c = customFrom(ev);
  if (c) {
    if (c.id && entries.some((e) => e.id === c.id)) return entries;
    return [...entries, c];
  }
  return uiApplyChatEvent(entries as ChatEntry[], ev);
}
```

`general/surface/index.tsx`：删除 `applyApprovalStatus`/`InlineApprovalCard` 导入与 `entries` 的 `applyApprovalStatus` 处理、删除 `byRequestId`/`renderApprovalCard`；改为：

```tsx
import { ApprovalCard } from '../../../src/trust/ApprovalCard.js';
// ...
const { waiting } = useSessionApprovals(sessionId);
// ...
return (
  <>
    {waiting.length > 0 && (
      <div className="approval-inline-stack">
        {waiting.map((proposal) => (
          <ApprovalCard key={proposal.id} proposal={proposal} claimOnMount />
        ))}
      </div>
    )}
    <StandardChatSurface {...props} session={session} onSessionCreated={onSessionCreated} />
  </>
);
```

`HomeView.tsx`：

```tsx
export interface HomeViewProps {
  // ...现有字段...
  pendingApprovals: ApprovalProposalLike[];
  onOpenApprovals?(): void;
  // 删除 timeoutMs
}

const { userName, agents, sessions = {}, sessionsLoaded = true, runtimePool, pendingApprovals, now = Date.now(), onNavigate, onOpenSession, onFocusSessionSearch, onOpenCommandPalette, onOpenApprovals } = props;

// 待你处理区：
<section className="home-card home-pending" aria-label="待你处理">
  <div className="home-card-head"><h2 className="home-card-title">待你处理</h2></div>
  {pendingCount === 0 ? (
    <p className="home-empty">没有待你处理的事项</p>
  ) : (
    <div className="home-pending-list">
      <button type="button" className="home-pending-row" onClick={() => onOpenApprovals?.()}>
        <span className="home-pending-icon" aria-hidden="true">审</span>
        <span className="home-pending-copy">
          <span className="home-pending-name">待你处理 {pendingCount} 项</span>
          <span className="home-pending-sub">打开审批抽屉查看并处理</span>
        </span>
      </button>
      {queue.map((item) => (
        <div key={item.queueId} className="home-pending-row is-static">
          <span className="home-pending-icon" aria-hidden="true">排</span>
          <span className="home-pending-copy">
            <span className="home-pending-name" title={item.label}>{item.label}</span>
            <span className="home-pending-sub">{item.profileName} · 排队中</span>
          </span>
          <span className="home-pending-meta">第 {item.position} 位</span>
        </div>
      ))}
    </div>
  )}
</section>
```

（删除 `Countdown`/`RiskBadge`/`present` 导入与旧 pendingApprovals.map 渲染；`pendingCount` 仍按 `pendingApprovals.length + queue.length` 计算。）

`App.tsx`：

```tsx
// 删除：import { ApprovalCenter } from './trust/ApprovalCenter.js';
const navigate = (s: ScreenId) => {
  if (s === 'approvals') {
    setDrawerDismissed(false);
    return;
  }
  const isAgent = agents.some((a) => a.id === s);
  if (isAgent) {
    commitCurrent(openNew(s));
    refreshSessions(s);
    return;
  }
  if (s === 'settings') setSettingsPane((prev) => ({ nonce: (prev?.nonce ?? 0) + 1 }));
  commitCurrent(openPage(s));
};

// requestExport 无 session：
if (!sid) { setDrawerDismissed(false); return; }

// HomeView 传参：
<HomeView
  userName={userName}
  agents={derivedAgents}
  sessions={sessions}
  sessionsLoaded={sessionsLoaded}
  runtimePool={runtimePool}
  pendingApprovals={pendingList}
  onNavigate={navigate}
  onOpenSession={onOpenSession}
  onFocusSessionSearch={() => setRailSearchSignal((n) => n + 1)}
  onOpenApprovals={() => setDrawerDismissed(false)}
/>

// surfaces 对象删除原来的 approvals: (...) 条目
```

删除文件：

```bash
git rm apps/desktop/agents/general/surface/approval-timeline.ts \
  apps/desktop/src/trust/ApprovalCenter.tsx \
  apps/desktop/src/trust/InlineApprovalCard.tsx \
  apps/desktop/src/approval/ApprovalDialog.tsx \
  apps/desktop/test/approval-timeline.test.ts \
  apps/desktop/test/approval.test.tsx
```

更新 `approval-shell.test.tsx`（按 Step 1 替换 `详情` 用例；无 ApprovalCenter/PermissionMode mocks）、`approval-inbox.test.tsx`（已用 ApprovalCard claimOnMount）；其余模态/抽屉堆叠用例保持不变。

- [ ] **Step 4: 无引用检查 + 跑测试确认通过**

Run:
```bash
rg -n "ApprovalCenter|InlineApprovalCard|ApprovalDialog|PermissionModeSelect|approval-timeline|shell-reviewer|reviewer-policy|shell-grant-store|createPiShellReviewer" apps packages --glob '!**/node_modules/**' --glob '!**/test/**'
```
Expected: 无输出（0 条生产代码引用）。
Run: `pnpm vitest run packages/agent-host/test/session-catalog.test.ts apps/desktop/test/surface-normalize.test.ts apps/desktop/test/general-surface.test.tsx apps/desktop/test/home-view.test.tsx apps/desktop/test/approval-shell.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add -A
git commit -m "refactor(ui): drop legacy approval rendering and duplicate approval surfaces"
```

---

## Task 18: 固化 P0b 统一 action 契约（resourceArgs / deferredTarget / connector.invoke / ConnectorActionExecutor / report.export 无 path 归一化）

**Files:**
- Create: `packages/approval/src/security/connector-contract.ts`
- Modify: `packages/approval/src/security/index.ts`（导出 `./connector-contract.js`）
- Modify: `apps/desktop/electron/main/security/action-normalizer.ts:23-45,120-235,340-395`
- Modify: `apps/desktop/electron/main/security/action-normalizer.ts` 的 `DEFAULT_TOOL_DESCRIPTORS` 中 `report.export` 描述符
- Test: `packages/approval/test/action-contract.test.ts`
- Test: `apps/desktop/test/action-normalizer.test.ts`（report.export 无 path / resourceArgs 用例）

**Interfaces:**
- Consumes: `Proposal`, `SecurityAction`, `ResourceKind`（Task 1/10）。
- Produces:
  - `NormalizedToolDescriptor` 增加 `resourceArgs?: string[]; deferredTarget?: 'save-dialog'`
  - `resourceArgs` 中每个字符串参数映射为 `ResourceRef{ kind:'connector-target', value:'connector-target:<value>', scope:'external' }`；缺参数抛 `ActionNormalizationError('INVALID_TARGET', 'missing resource argument: <name>')`。
  - `deferredTarget:'save-dialog'` 时归一化不再要求 `pathArgs`，固定追加 `ResourceRef{ kind:'connector', value: descriptor.toolName, scope:'external' }`。
  - `DEFAULT_TOOL_DESCRIPTORS` 中 `report.export` 变为 `{ toolName:'report.export', capability:'connector.invoke', approvalClass:'human_required', risk:'write', deferredTarget:'save-dialog', externalEffect:'connector', reason:'导出报告文件' }`（无 `pathArgs`）。
  - `connector-contract.ts` 导出：`ConnectorAuditMode = 'engine-action' | 'business-proposal'`、`ConnectorExportErrorCode`、`ConnectorExportResult`、`ConnectorExportRequest`、`ConnectorActionExecutor`、`CONNECTOR_AUDIT_EVENTS`。

- [ ] **Step 1: 写失败测试 `packages/approval/test/action-contract.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import {
  CONNECTOR_AUDIT_EVENTS,
  type ConnectorActionExecutor,
  type ConnectorExportRequest,
  type ConnectorExportResult,
} from '../src/security/index.js';

describe('P0b connector action contract', () => {
  it('business-proposal never emits any action.* event', () => {
    const events = Object.values(CONNECTOR_AUDIT_EVENTS['business-proposal']).flat();
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => !event.startsWith('action.'))).toBe(true);
    expect(events).toContain('proposal.denied');
    expect(events).toContain('proposal.expired');
    expect(events).toContain('execution.blocked');
    expect(events).toContain('proposal.failed');
    expect(events).toContain('connector.export.failed');
  });

  it('engine-action emits action.denied/failed and never connector.export.failed', () => {
    const events = Object.values(CONNECTOR_AUDIT_EVENTS['engine-action']).flat();
    expect(events).toContain('action.denied');
    expect(events).toContain('action.failed');
    expect(events).not.toContain('connector.export.failed');
    expect(CONNECTOR_AUDIT_EVENTS['engine-action'].succeeded).toEqual([]);
  });

  it('ConnectorActionExecutor exposes a typed executeApprovedExport method', async () => {
    const executor: ConnectorActionExecutor = {
      executeApprovedExport: async (request: ConnectorExportRequest): Promise<ConnectorExportResult> =>
        request.auditMode === 'engine-action' ? { ok: true } : { ok: true },
    };
    expect(typeof executor.executeApprovedExport).toBe('function');
  });
});
```

`apps/desktop/test/action-normalizer.test.ts` 新增：

```ts
it('normalizes report.export with no path and a fixed connector resource', async () => {
  const action = await normalizer().normalize(
    { requestId: 'r-exp', toolName: 'report.export', args: { summary: { title: '报告' } } },
    grant,
  );
  expect(action).toMatchObject({
    toolName: 'report.export',
    capability: 'connector.invoke',
    approvalClass: 'human_required',
    risk: 'write',
    resources: [{ kind: 'connector', value: 'report.export', scope: 'external' }],
  });
  expect((action as { externalEffect?: string }).externalEffect).toBe('connector');
});

it('maps resourceArgs to connector-target resources and rejects missing ones', async () => {
  const targeted = createActionNormalizer({
    descriptors: [{
      toolName: 'tender.status', capability: 'connector.invoke', approvalClass: 'human_required',
      risk: 'write', resourceArgs: ['targetTenderId'], externalEffect: 'connector', reason: '外部工具',
    }],
    protectedRoots: [], probe: probe(),
  });
  const action = await targeted.normalize(
    { requestId: 'r-t', toolName: 'tender.status', args: { targetTenderId: 'T-42' } },
    grant,
  );
  expect(action.resources[0]).toEqual({
    kind: 'connector-target', value: 'connector-target:T-42', scope: 'external',
  });
  await expect(targeted.normalize({ requestId: 'r-t2', toolName: 'tender.status', args: {} }, grant))
    .rejects.toMatchObject({ code: 'INVALID_TARGET' });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/approval/test/action-contract.test.ts apps/desktop/test/action-normalizer.test.ts`
Expected: FAIL（契约模块与 resourceArgs/deferredTarget 未实现；report.export 仍要求 path）。

- [ ] **Step 3: 实现 `connector-contract.ts` 与描述符契约**

`packages/approval/src/security/connector-contract.ts`：

```ts
import type { Proposal } from '../proposal.js';
import type { SecurityAction } from './types.js';

export type ConnectorAuditMode = 'engine-action' | 'business-proposal';

export type ConnectorExportErrorCode =
  | 'EXPORT_PATH_CANCELED'
  | 'TARGET_DENIED'
  | 'EXPORT_HIGH_RISK_DENIED'
  | 'EXPORT_OVERWRITE_CANCELLED'
  | 'BACKUP_FAILED'
  | 'ATOMIC_WRITE_FAILED'
  | 'APPROVAL_INVALIDATED'
  | 'IO_FAILED';

export type ConnectorExportResult =
  | { ok: true }
  | { ok: false; error: { code: ConnectorExportErrorCode; message: string } };

export interface ConnectorExportRequest {
  proposal: Proposal;
  /** Fixed by the caller; never derived from payload or renderer input. */
  auditMode: ConnectorAuditMode;
  /** Main-owned: save dialog + path classification + high-risk/overwrite confirmation. */
  bindSavePath(action: SecurityAction): Promise<
    | { ok: true; canonicalPath: string; approvedAction: SecurityAction; authorization: import('./types.js').ExecutionAuthorization }
    | { ok: false; error: { code: ConnectorExportErrorCode; message: string } }
  >;
}

export interface ConnectorActionExecutor {
  executeApprovedExport(request: ConnectorExportRequest): Promise<ConnectorExportResult>;
}

/**
 * Ownership matrix used by P0b's connector-action-executor.ts.
 * - engine-action: the engine already wrote action.ask/action.approved at decision
 *   time; executor must NOT write a second action.approved on success. Cancellation
 *   writes action.denied, failures write action.failed, and it never writes
 *   connector.export.failed.
 * - business-proposal: never writes ANY action.* event. Cancellation/timeout writes
 *   proposal.denied/proposal.expired + execution.blocked; failure writes
 *   proposal.failed + connector.export.failed; success writes proposal.executed +
 *   connector.* provenance (and report_exported is appended by requestExportReport
 *   only after executeApprovedExport returns { ok: true }).
 */
export const CONNECTOR_AUDIT_EVENTS = {
  'engine-action': {
    canceled: ['action.denied'],
    failed: ['action.failed'],
    succeeded: [],
  },
  'business-proposal': {
    canceled: ['proposal.denied', 'proposal.expired', 'execution.blocked'],
    failed: ['proposal.failed', 'connector.export.failed'],
    succeeded: ['proposal.executed', 'connector.*'],
  },
} as const;
```

`action-normalizer.ts`：`NormalizedToolDescriptor` 增加 `resourceArgs?: string[]; deferredTarget?: 'save-dialog';`；`normalize()` 的资源构建改为：

```ts
      const resources: ResourceRef[] = [];
      if (descriptor.deferredTarget === 'save-dialog') {
        resources.push({ kind: 'connector', value: descriptor.toolName, scope: 'external' });
      } else {
        for (const name of descriptor.pathArgs ?? []) {
          const value = args[name];
          if (typeof value !== 'string' || !value.trim()) {
            throw new ActionNormalizationError('INVALID_TARGET', `missing path argument: ${name}`);
          }
          resources.push(await classifyPath(value, grant, options));
        }
      }
      for (const name of descriptor.resourceArgs ?? []) {
        const value = args[name];
        if (typeof value !== 'string' || !value.trim()) {
          throw new ActionNormalizationError('INVALID_TARGET', `missing resource argument: ${name}`);
        }
        resources.push({
          kind: 'connector-target',
          value: `connector-target:${value.trim()}`,
          scope: 'external',
        });
      }
```

`DEFAULT_TOOL_DESCRIPTORS` 中 `report.export` 描述符替换为：

```ts
  {
    toolName: 'report.export',
    capability: 'connector.invoke',
    approvalClass: 'human_required',
    risk: 'write',
    deferredTarget: 'save-dialog',
    externalEffect: 'connector',
    reason: '导出报告文件',
  },
```

（P0 只固化描述符与归一化契约；`pi-runtime-tools.ts` 的 `propose` 旁路、渲染层 `requestExportReport` 与 `decideApproval` 执行段在 P0b 接入时再切换，P0 不改变它们的运行行为。同步更新 `action-normalizer.test.ts` 中旧的 `report.export` missing path 断言。）

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run packages/approval/test/action-contract.test.ts apps/desktop/test/action-normalizer.test.ts packages/approval/test/proposal.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/approval/src/security/connector-contract.ts packages/approval/src/security/index.ts apps/desktop/electron/main/security/action-normalizer.ts packages/approval/test/action-contract.test.ts apps/desktop/test/action-normalizer.test.ts
git commit -m "feat(approval): freeze P0b unified action and connector executor contract"
```

---

## Task 19: 全量回归、验收映射签收与提交清理

**Files:**
- 无生产文件新增；若上列测试发现回归，仅修复对应失败断言/实现。

**Interfaces:**
- Consumes: Task 1–18 全部。
- Produces: 可合并的 P0 实现分支（每个 Task 独立 commit）。

- [ ] **Step 1: 跑类型检查**

Run: `pnpm --filter @sparkii/desktop typecheck`
Expected: PASS（`tsconfig.json` 与 `tsconfig.electron.json` 均无错误）。

- [ ] **Step 2: 跑 P0 相关测试全集**

Run:
```bash
pnpm vitest run \
  packages/approval/test/high-risk.test.ts \
  packages/approval/test/security-policy.test.ts \
  packages/approval/test/capability-gateway.test.ts \
  packages/approval/test/gate.test.ts \
  packages/approval/test/proposal.test.ts \
  packages/approval/test/action-contract.test.ts \
  packages/config/test/approval-policy.test.ts \
  packages/agent-host/test/coding-tools.test.ts \
  packages/agent-host/test/workspace-tools.test.ts \
  packages/agent-host/test/tool-registry.test.ts \
  packages/agent-host/test/workspace-guard.test.ts \
  packages/agent-host/test/session-catalog.test.ts \
  apps/desktop/test/action-normalizer.test.ts \
  apps/desktop/test/shell-command-safety.test.ts \
  apps/desktop/test/windows-platform.test.ts \
  apps/desktop/test/atomic-file.test.ts \
  apps/desktop/test/workspace-backup.test.ts \
  apps/desktop/test/workspace-executor.test.ts \
  apps/desktop/test/document-access.test.ts \
  apps/desktop/test/approval-memory.test.ts \
  apps/desktop/test/runtime-action-router.test.ts \
  apps/desktop/test/trusted-dirs.test.ts \
  apps/desktop/test/approval-preview.test.ts \
  apps/desktop/test/approval-p0-acceptance.test.ts \
  apps/desktop/test/profile-policy.test.ts \
  apps/desktop/test/bid-writing-profile.test.ts \
  apps/desktop/test/task-grant-factory.test.ts \
  apps/desktop/test/permission-mode-conformance.test.ts \
  apps/desktop/test/approval-present.test.ts \
  apps/desktop/test/approval-inbox.test.tsx \
  apps/desktop/test/approval-trust.test.tsx \
  apps/desktop/test/approval-diff.test.tsx \
  apps/desktop/test/approval-shell.test.tsx \
  apps/desktop/test/settings-permissions-pane.test.tsx \
  apps/desktop/test/settings-redesign.test.tsx \
  apps/desktop/test/settings-store.test.ts \
  apps/desktop/test/general-surface.test.tsx \
  apps/desktop/test/surface-normalize.test.ts \
  apps/desktop/test/home-view.test.tsx \
  apps/desktop/test/host-shell-adapter.test.ts \
  apps/desktop/test/preload-api.test.ts \
  apps/desktop/test/runtime-assemble.test.ts
```
Expected: 全部 PASS。

- [ ] **Step 3: 跑全量测试并处理全量特有影响**

Run: `pnpm test`（root vitest 全量，`forks` pool，可能耗时较长；出现 OOM 时用 `pnpm vitest run --pool=forks --poolOptions.forks.singleFork apps/desktop/test/<file>` 复现单文件）。
说明：全量跑会揭示 grep 未覆盖的 mock/快照测试（特别是 `apps/desktop/test/app-*.test.tsx`、`contract-surface.test.tsx` 中的 `getPermissionModeState`/`setChatPermissionMode` mock 字段与 `highRiskDoubleConfirm` 夹具）。逐个按 Task 16 的迁移表更新，不要回退实现。
Expected: 全部 PASS。

- [ ] **Step 4: 按映射表逐项签收**

先自动校验映射表中引用的测试文件全部存在（不允许「映射写了一个不存在的文件」）：

```bash
for f in \
  packages/approval/test/high-risk.test.ts packages/approval/test/security-policy.test.ts \
  packages/approval/test/capability-gateway.test.ts packages/approval/test/gate.test.ts \
  packages/approval/test/proposal.test.ts packages/approval/test/action-contract.test.ts \
  packages/config/test/approval-policy.test.ts \
  packages/agent-host/test/coding-tools.test.ts packages/agent-host/test/workspace-tools.test.ts \
  packages/agent-host/test/tool-registry.test.ts packages/agent-host/test/workspace-guard.test.ts \
  packages/agent-host/test/session-catalog.test.ts \
  apps/desktop/test/action-normalizer.test.ts apps/desktop/test/shell-command-safety.test.ts \
  apps/desktop/test/windows-platform.test.ts apps/desktop/test/atomic-file.test.ts \
  apps/desktop/test/workspace-backup.test.ts apps/desktop/test/workspace-executor.test.ts \
  apps/desktop/test/document-access.test.ts apps/desktop/test/approval-memory.test.ts \
  apps/desktop/test/runtime-action-router.test.ts apps/desktop/test/trusted-dirs.test.ts \
  apps/desktop/test/task-grant-factory.test.ts \
  apps/desktop/test/approval-preview.test.ts apps/desktop/test/approval-p0-acceptance.test.ts \
  apps/desktop/test/profile-policy.test.ts apps/desktop/test/bid-writing-profile.test.ts \
  apps/desktop/test/permission-mode-conformance.test.ts apps/desktop/test/approval-present.test.ts \
  apps/desktop/test/approval-inbox.test.tsx apps/desktop/test/approval-trust.test.tsx \
  apps/desktop/test/approval-diff.test.tsx apps/desktop/test/approval-shell.test.tsx \
  apps/desktop/test/settings-permissions-pane.test.tsx apps/desktop/test/settings-redesign.test.tsx \
  apps/desktop/test/settings-store.test.ts apps/desktop/test/general-surface.test.tsx \
  apps/desktop/test/surface-normalize.test.ts apps/desktop/test/home-view.test.tsx \
  apps/desktop/test/host-shell-adapter.test.ts apps/desktop/test/preload-api.test.ts \
  apps/desktop/test/runtime-assemble.test.ts; do test -f "$f" || echo "MISSING $f"; done
```
Expected: 无 `MISSING` 输出。再校验关键断言对应的测试名真实存在：

```bash
check_test() { rg -qF "$2" "$1" || echo "MISSING TEST $1 :: $2"; }
check_test apps/desktop/test/approval-p0-acceptance.test.ts "P0-A1: external ordinary file read"
check_test apps/desktop/test/approval-p0-acceptance.test.ts "P0-A9b: external overwrite preview"
check_test apps/desktop/test/approval-p0-acceptance.test.ts "P0-A9b failure: external overwrite"
check_test apps/desktop/test/approval-p0-acceptance.test.ts "P0-A3: external write asks exactly once"
check_test apps/desktop/test/approval-p0-acceptance.test.ts "P0-A4: trusted dir 10 writes + 10 reads"
check_test apps/desktop/test/approval-p0-acceptance.test.ts "P0-A5: four high-risk root types"
check_test apps/desktop/test/approval-p0-acceptance.test.ts "P0-A6: dataDir target does not exist"
check_test apps/desktop/test/approval-p0-acceptance.test.ts "P0-A7: hard-link alias"
check_test apps/desktop/test/approval-p0-acceptance.test.ts "P0-A8: another agent workspace"
check_test apps/desktop/test/approval-p0-acceptance.test.ts "P0-A17/A19: scratch ordinary file"
check_test apps/desktop/test/approval-p0-acceptance.test.ts "P0-A18: reading ~/.ssh/id_rsa"
check_test packages/approval/test/security-policy.test.ts "evaluates mixed-scope move resources"
check_test packages/agent-host/test/tool-registry.test.ts "runs external read, ls, grep and find"
check_test apps/desktop/test/approval-inbox.test.tsx "excludes a claimed inline card"
check_test apps/desktop/test/approval-trust.test.tsx "shows the fixed red warning copy"
check_test packages/agent-host/test/coding-tools.test.ts "sends bash through Main"
check_test packages/agent-host/test/workspace-guard.test.ts "allows outside and credential paths"
```

Expected: 无 `MISSING TEST` 输出。再逐行核对本文映射表：每个断言对应测试文件里有对应 `it(...)`（若映射表新增条目，同步往上述 `check_test` 追加）；在 PR 描述中贴出每行测试名与 pass 结果；确认无跳过（`.skip`/`.only`）用例。

- [ ] **Step 5: 最终提交与 PR**

```bash
git status --short
git add -A
git commit -m "test: complete P0 approval & audit acceptance coverage"
```

---

## 现有会被行为变更打破的测试与修改清单

| 测试文件 | 被打破的原因 | 如何改 |
| --- | --- | --- |
| `packages/approval/test/security-policy.test.ts` | 外部写 deny→ask、旧 strict、`requireApproval` 顺序、`autoApprove`、旧硬拒绝/trustAnchor 语义 | Task 5 重写用例：外部读 allow、外部写 ask、高危 `platform.high-risk-confirm`、trusted allow、shellSafety、requireApproval 仅升 allow、input 只读 deny；夹具只留 `requireApproval/timeoutMs` |
| `packages/approval/test/workspace-boundary.test.ts` | `workspaceBoundary: strict` 退役 | Task 5 `git rm`；语义并入 `security-policy.test.ts` |
| `packages/approval/test/permission-mode.test.ts` | `permission-mode.ts` 删除 | Task 16 `git rm` |
| `packages/approval/test/reviewer-contract.test.ts` | `reviewer.ts` 删除 | Task 16 `git rm` |
| `packages/approval/test/gate.test.ts` / `proposal.test.ts` | `proposal.created` payloadSummary 改元数据、Proposal 新字段、timeoutMs | Task 10 新增断言；已有 payload Summary 断言更新为 `{toolName,targetSystem}` |
| `packages/approval/test/capability-gateway.test.ts` | lease 对 hardDenyReason/high-risk 规则变化 | Task 7 新增 high-risk allow、hardDeny reject 用例 |
| `packages/config/test/approval-policy.test.ts` | schema 只保留 requireApproval/timeoutMs、旧字段 strip | Task 16 重写测试（旧字段忽略、缺省值、非正 timeout 拒绝） |
| `apps/desktop/test/action-normalizer.test.ts` | trustAnchor/凭据变 highRiskReason、reparse/保留目录不抛错、report.export 无 path、bash 新 shellSafety | Task 3/4/18 重写/新增；断言 `hardDenyReason`/`highRiskReason`/`scope:'trusted'/'high-risk'`/resourceArgs/deferredTarget |
| `apps/desktop/test/workspace-executor.test.ts` | `execute` 必传 auth、external/trusted/high-risk 允许、备份/原子写、输入/adapter 拒绝 | Task 7 全局加 `authFor`，新增加密/外部/高危/alias/backup 用例；旧 `rejects ... trust-anchor paths` 改为 credential high-risk + alias hard deny |
| `apps/desktop/test/document-access.test.ts` | P0 过渡：高危返回 `HIGH_RISK_DENIED`，不崩溃、不误放行 | Task 7 更新断言；新增 trusted/high-risk 拒绝用例 |
| `apps/desktop/test/runtime-action-router.test.ts` | 移除 reviewer/auto_review/task scope/shellGrants；新增 session memory/auth/高危/preview；external write ask；shell 可用；`requestApproval(action,grant,outcome)`/`execute(...,auth)` | Task 9 重写 harness 与用例（删除 auto_review 全段与 reviewer 用例；改写外部读写/shell/高危/memory；旧 strict 段改为 P0-A1/A3） |
| `apps/desktop/test/task-grant-factory.test.ts` | `permissionMode` 强制 `ask`；ProtectedRoot 新增字段不破坏旧夹具 | Task 16 更新 permissionMode 断言为 `'ask'`（输入 auto_review 也回归 ask） |
| `apps/desktop/test/profile-policy.test.ts` | normalize 只返回 requireApproval/timeoutMs | Task 16 重写：只断言两个字段；旧模式/autoApprove/highRiskDoubleConfirm 字段被忽略 |
| `apps/desktop/test/bid-writing-profile.test.ts` | `workspaceBoundary: strict` 退役 | Task 16 删除 strict 断言，改为解析后仅 `requireApproval/timeoutMs` |
| `apps/desktop/test/permission-mode-conformance.test.ts` | 任务要求删除 permission mode/reviewer、prompt 改口径 | Task 16 重写为 yaml 键集合、删除模块存在性、`system.md` 新口径；删除 `ShellGrantStore/createPiShellReviewer` 正则引用 |
| `apps/desktop/test/runtime-assemble.test.ts` | `RuntimeSecurity` 无 reviewer/shellGrants；settings 无 reviewer 配置 | Task 16 删除 reviewer 的 4 个用例，断言 `security.trustedDirs`/`approvalMemory` 存在；删 `settings.permissionModes` 用例 |
| `apps/desktop/test/shell-reviewer.test.ts`、`session-permission-mode.test.ts`、`shell-grant-store.test.ts`、`permission-mode-ui.test.tsx` | 被删模块/UI | Task 16 `git rm` |
| `apps/desktop/test/approval-timeline.test.ts` | `approval-timeline.ts` 删除 | Task 17 `git rm`；过滤语义由 `surface-normalize.test.ts` 覆盖 |
| `apps/desktop/test/approval.test.tsx` | `ApprovalDialog.tsx` 删除 | Task 17 `git rm` |
| `apps/desktop/test/approval-inbox.test.tsx` | `InlineApprovalCard` 删除、`task` scope 改 `session`、卡片新按钮 | Task 14 改用 `<ApprovalCard claimOnMount />`；scope 断言更新为 `session`/`trust-dir` |
| `apps/desktop/test/approval-trust.test.tsx` | `ApprovalCenter` 删除；高危文案/倒计时/按钮变化 | Task 14 删除 ApprovalCenter 用例；更新高危警示文案、`timeoutMs` 300s/60s、无 session/trust 按钮断言 |
| `apps/desktop/test/approval-shell.test.tsx` | 移除 `getPermissionModeState`/`setChatPermissionMode` mock；抽屉/高危行为保留 | Task 16 删 mock 字段；Task 17 确认无 ApprovalCenter 依赖 |
| `apps/desktop/test/approval-present.test.ts` | present 新增按钮/文案/高危分类 | Task 14 新增断言 |
| `apps/desktop/test/general-surface.test.tsx` | 旧 `applyApprovalStatus` 投影不再存在；inline 改为 waiting 列表直接渲染 `ApprovalCard claimOnMount` | Task 17 更新：旧 approval_required 不显示等待审批；等待 proposal 仍渲染卡片 |
| `apps/desktop/test/home-view.test.tsx` | 独立 pending 倒计时列表改为入口按钮 | Task 17 改为「待你处理 N 项」按钮 + 点击 `onOpenApprovals`；无 `.home-countdown` |
| `apps/desktop/test/settings-redesign.test.tsx` | 新增「权限与审批」导航项 | Task 15 补断言；保留旧假控件不存在断言 |
| `packages/agent-host/test/coding-tools.test.ts` | bash 从禁用桩改为发 Main；edit 不再额外 read；外部写不本地拒绝；backupPath details | Task 13 重写 bash/edit/外部写/backupPath 用例 |
| `packages/agent-host/test/workspace-tools.test.ts` | delete/move 外部路径不再本地 OUTSIDE_WORKSPACE | Task 13 改为断言发 Main；保留 `.sparkii`/reparse/hardlink 拒绝用例 |
| `packages/agent-host/test/workspace-guard.test.ts` | 本地不再按 workspace 根/凭据名裁决；`resolveWorkspacePath`/`resolveGuardedReadPath` 语义变化 | Task 13 改用 `resolveAuthorizedReadPath`/`preflightToolPath`；删除 OUTSIDE/TRUST_ANCHOR 断言，保留 reserved/reparse/hardlink |
| `packages/agent-host/test/tool-registry.test.ts` | read/ls/grep/find 外部路径不再被本地拒绝 | Task 13 新增外部 canonicalPath 用例；保留 skillDir 例外用例 |
| `packages/agent-host/test/session-catalog.test.ts` | 新增旧审批 custom entry 过滤 | Task 17 新增断言 |
| `apps/desktop/test/surface-normalize.test.ts` | normalize 过滤旧审批 custom entry | Task 17 新增用例；已有「pairs toolResult across approval custom rows」仍 PASS（因 custom row 被过滤，工具卡仍合并） |
| `apps/desktop/test/preload-api.test.ts` | 移除 permission mode 方法、新增 trusted dirs 方法 | Task 12/16 更新 API 键列表 |
| `apps/desktop/test/ipc.test.ts` | 移除 permission mode IPC 段/相关 mock；`decideApproval` scope 联合类型扩展；`listPendingApprovals` 带 timeoutMs | Task 12/16 删除旧段、更新 mock/夹具；保留/回归 report.export 业务确认现有测试 |
| `apps/desktop/test/{account-logout-entry,app-bid-new-conversation,app-general,app-knowledge,app-surface-crash,app-workflow,chat-detail-level-menu,chat-send-feedback,chat-stream-perf,contract-surface,model-capability-warning}.test.{ts,tsx}` | mock 里的 `getPermissionModeState`/`setChatPermissionMode` 在 `SparkiiApi` 类型移除后多余或类型报错；`PermissionModeProvider` 移除 | Task 16 用 `rg -l "getPermissionModeState|setChatPermissionMode" apps/desktop/test` 定位并删除这两个 mock 字段/方法 |
| `apps/desktop/test/settings-store.test.ts` | 旧 `approvalTimeoutMs`/`permissionModes` 被 normalize 移除 | Task 16 新增断言（已有 roundtrip 测试保留） |
| `apps/desktop/test/ipc.test.ts` / `memory-*.test.ts` | 夹具 `highRiskDoubleConfirm` 等字段被 schema strip 或类型移除 | Task 16 用 `rg -l "highRiskDoubleConfirm|defaultPermissionMode|allowedPermissionModes|workspaceBoundary" apps packages` 定位并删旧字段，改为 `requireApproval/timeoutMs` |

## Follow-ups（P0b / P1 / P2 依赖，不在本 P0 计划实施）

1. **P0b 独立 spec 修订**（R4 #1/#2/#3/#4/#7/#9）：删除 P0b 验收表中 P0b-A7 与 P0b-A8 之间的空行；把 `parentProposalId`（及本计划新增的 `parentActionId`）列入 `Proposal` 字段清单并说明 `isPendingProposal`/UI/审计继承；明确 `report.export` 二次确认关联规则：`engine-action` 新建 pending proposal（`parentActionId` 指向原 actionId，不覆盖原 approved proposal，`validateApproval` 双绑），`business-proposal` 新建 `parentProposalId` 关联 proposal（继承 `timeoutMs`/preview/risk）；明确 `ExecutionAuthorization` 与 CAS 绑定时机：engine-action 在 `updateApprovedPayload` 后由 router/executor 重新构造绑定新 payloadHash 的 Main-only auth，business-proposal 在 Main 内 `executeApprovedExport` 构造并校验，不交给 Runtime；`CONNECTOR_AUDIT_EVENTS` 文案锁死（engine-action 的 `action.approved` 由引擎写入，executor 成功不重复写）。
2. **P0b 实施**（依赖本计划 Task 6/7/9/10/12/18 的接口）：新增 `apps/desktop/electron/main/security/connector-action-executor.ts` 实现 `ConnectorActionExecutor` 与 spec §3.1 步骤 1–8（保存对话框 → 路径分类 → 硬拒绝 → 高危二次确认 → 普通覆盖确认及旧文件预览 → `updateApprovedPayload` CAS 绑定 canonical path → 共享 `workspace-backup` 备份 + `atomic-file` 原子写 → lease/执行 → 按 `auditMode` 写事件）；`reportConnector` 直写退役；`ipc.ts` `decideApproval` 去执行化（只 `gate.decide` + `broker.decide`）；`requestExportReport` 返回 `{ok:false, approved:false, error}` 并更新 `preload/api-types.ts:805`、`api.ts:95`、`App.tsx:880` 错误展示；`pi-runtime-tools.ts:155-160` 移除 `propose` 旁路；`workflow.ts:516-528` tool step 收口；专用智能体逐 profile 迁移（tender-radar 读/写/高危、personal.*、bid.create_project、knowledge-qa `rag-cache`、`memory_forget`）；清空 `tender-radar`/`contract-review`/`procurement-review` 的 `requireApproval` 重复项；`memory.write` capability 与 `memory`/`plugin` scope 接入；`knowledge.fetch_document` 内部缓存写 allow。
3. **P1 审计**（依赖 Task 10 的 `proposal.created` 元数据改动）：`audit` 表加 `risk`/`scope` 列与迁移 `2026-12-24-audit-v2`；工具动作 `proposal.*` 退役（Gate 跳过 `executionMode:'caller'` 审计）；`action.allowed`+`action.executed` 双行收敛（区内/信任目录 CRUD 0 行）；`tool.local.*` 去日志镜像；`App.tsx` 导出按筛选（删 `api.diagnostics()` 调用）；旧主库存量 `proposal.created`/`tool.read` ontology query 脱敏；归档库追加前列补全；实现 P1-A1..A8 断言。
4. **P2 会话内容**：`session-content-policy.ts`、write/edit 引用化、read/bash TTL+上限、`knowledge-scrub.ts` 历史迁移（含移除旧审批 custom entry）、Pi 1.11 annotations/`context`/`tool_execution_end` 兜底审计、工具卡兼容；实现 P2-A1..A7 断言。

## 自查（writing-plans Self-Review）

1. **Spec coverage**：§2.1–§2.4、§3.1（P0 部分）、§3.2、§3.3、§3.4、§3.5、§3.6 的 P0 取值、§4.1（P0 的 `proposal.created` 去正文 + 新授权事件 + 矩阵参照）、§4.2 旧审批 entry 过滤、§4.3 旧配置兼容、§7 P0-A1..A19（含 A9b）均已映射到 Task 1–19 与具体测试文件；P0b 合同（resourceArgs/deferredTarget/connector.invoke/ConnectorActionExecutor/report.export 无 path/审计模式矩阵）在 Task 18 固化，P0b 实施与 P1/P2 明确留在 Follow-ups。
2. **Placeholder scan**：全文无未定事项、无「同 Task N 省略代码」、无未定义类型引用；删除/配置/测试步骤均给出实际命令或代码。
3. **Type consistency**：`ResourceScope`（含 `trusted`/`high-risk`/`plugin`）、`ResourceKind`（含 `connector-target`/`memory`）、`PolicyOutcome.risk/memoryEligible`、`ExecutionAuthorization{approvedHighRisk,actionId,approvedPayloadHash}`、`ApprovalResolution.choice`（`once|session|trust-dir|deny`）、`TrustedDirStore.paths(): string[]`、`classifyShellCommand()` 异步签名、`createWorkspaceExecutor({probe,dataDir,trustedDirs})`、`ConnectorAuditMode/ConnectorExportResult/ConnectorActionExecutor` 在相邻 Task 的 Consumes/Produces 中一致。
4. **判定口径修正**：R4 十条注意项已分别收编（对照表）；R4 #5 的 `planMode`/`external fs.write` 显式顺序在 Task 5 实现并测；R4 #8 git 不进入 session 记忆在 Task 4/5/9 实现并测；R4 #10 信任目录写穿缓存在 Task 11 实现并测。
5. **计划评审 R2 修复（arch-review-plan-p0-r2.md，2 BLOCK + 13 非阻塞）**：Task 12 同步删除两个 mode IPC handler（getPermissionModeState/setChatPermissionMode）与全部导入，避免引用已删 reviewer 字段/常量，补删 ipc.ts:964-968 的 `'user-task'` 取消钩子与 950-954 的 reviewer 取消钩子，Step 4 加 typecheck + 残留 rg；Task 9 `trustDirectory` 返回 rollback 在 action.approved 审计失败时回滚新信任目录，session-granted 审计改到两项审计均成功后才授予记忆（不再 clearSession）；Task 12 world read try/catch + 删未用变量 + 注明注入测试 roots 与真实 localAppData/%TEMP% 口径；Task 16 补 ipc.test 全部 security 桩 rg、permissionRuntime/securityStub 清零、6 个 approval.yaml 显式清单与 rg；Task 14 补 ApprovalCenter import/describe 删除行号；Task 17 补 renderGeneral Provider 说明；Task 12 summary 改用中文动作词；Task 19 加测试名存在性脚本。原 9 BLOCK + 14 非阻塞修复保留：
6. **上一轮计划评审修复（arch-review-plan-p0.md，9 BLOCK + 14 非阻塞）**：倒计时改为 `Countdown` 实际 `${left}s` 断言（Task 14）；`action.approved` 移至 scope/trust-dir 校验之后并改 `auditDecision` fail-closed（Task 9）；`fs.write` 多资源逐项判定（move 混合 scope，Task 5）；`GuardedReadPath`/`preflightToolPath` 类型闭合与 typecheck（Task 13）；`ipc.ts` 残留 `resolveSessionPermissionMode`/`REVIEWER_USER_TASK_LIMIT`/`shellGrants`/草稿 createSession 全量列出（Task 12/16）；`ipc.test.ts` `ShellGrantStore`/host-shell/R8 与 `approval-shell.test.tsx` ApprovalCenter 用例具体改法（Task 16/17）；P0-A4 改 `choice:'deny'` 并补 10 次真实读（Task 12）；验收测试补齐 P0-A1/A5/A9b/P0-A17 settings 与 A16 ls/grep/find 并同步映射（Task 12/13）；`PlatformProfilePolicy` 保持必填直到 Task 16、Task 5/9/12 fixture 带全字段与 Task 16 删除后 fallback（Task 1/5/9/12/16）；非阻塞项（PowerShell profile、volume 断言、shell reason、type/where、prune symlink、ensureAuthorizedDirectory reparse、OTHER_WORKSPACE trusted、summary 提示、settings 写盘断言、claim 测试、Task 19 文件存在性校验）均已收编。

