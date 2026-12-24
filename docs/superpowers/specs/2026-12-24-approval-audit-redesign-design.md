# 审批与审计体系重构设计

日期：2026-12-24
状态：待架构评审 / 待 owner 确认
实施范围：本文件只定义正式设计契约；代码改动在后续实施计划中按 P0/P1/P2 分阶段落地。
依据输入：
- owner 定稿口径：`2026-12-24-approval-audit-final-decisions.md`（第 3 轮）
- 只读现状盘点报告：`inventory-report.md`（下文物证均引用其 file:line，并已对照仓库当前代码复核）
- 讨论稿 v1：`2026-12-24-approval-audit-design.md`

## 1. 背景与现状诊断

当前桌面的「审批」实际上是两套互不相通的机制，审计则是三份不同用途的数据混在一起。

### 1.1 审批现状：两套机制并存，且存在「白弹」和死路径

| 现象 | 代码物证 | 直接影响 |
| --- | --- | --- |
| 工作区 CRUD 已直通，不再弹窗 | `packages/approval/src/security/policy.ts:189-206`（`workspace.read` / `workspace.crud` allow）；`apps/desktop/electron/main/security/action-normalizer.ts:105-169`（工具描述符）；`apps/desktop/test/coding-tools.test.ts:90-111` | 真正会弹审批的并不是区内读写 |
| 工作区外读会「先弹窗、批准后仍被拒」 | `packages/approval/src/security/policy.ts:71-87,184-187`（只有 `workspaceBoundary: strict` 才 allow）；`apps/desktop/agents/general/security/approval.yaml:1-5`（general 未声明 strict）；`packages/agent-host/src/tool-registry.ts:120-154` 与 `packages/agent-host/src/workspace-guard.ts:243-338`（本地 `OUTSIDE_WORKSPACE` 再拒绝） | 用户批了也读不到，属于白弹 |
| 第二套审批绕开策略 | `packages/agent-host/src/pi-runtime-tools.ts:155-160`（连接器写一律 `propose`）；`apps/desktop/electron/main/workflow.ts:76-135`（broker 直接进 `ApprovalGate`）；`packages/approval/src/gate.ts:52-89` | `requireApproval`、`workspaceBoundary` 对 `report.export`、`tender.*` 等不生效；`bid-writing` 的 `workspaceBoundary: strict` 对 `report.export` 也不生效（`apps/desktop/electron/main/ipc.ts:4820-4931`） |
| 权限模式选择器仍在，但只影响 shell，而通用智能体 shell 被本地禁用 | `apps/desktop/src/trust/PermissionModeSelect.tsx:16-25,126-176`；`apps/desktop/src/surface/standard-chat.tsx:938`；`apps/desktop/electron/main/security/runtime-action-router.ts:553`；`packages/agent-host/src/coding-tools.ts:170-175,192-196`（`shellExec` 桩恒返回「模型 Shell 已禁用」） | 用户看到「每次询问 / 自动审查」但多数路径无实际作用 |
| 死配置与失配 | `autoApprove`、`highRiskDoubleConfirm` 在 `apps/desktop/electron/main/security/profile-policy.ts:74-85` 被解析却在 `evaluatePolicy` 从未读取；`AppSettings.approvalTimeoutMs` 在 `apps/desktop/electron/main/settings.ts:18` 全仓无引用；UI 倒计时硬编码 120s（`apps/desktop/src/trust/HighRiskApprovalDialog.tsx:12`、`ApprovalCenter.tsx:13`、`apps/desktop/src/platform/HomeView.tsx:53`），profile 实际 `timeoutMs: 300000`（`apps/desktop/agents/general/security/approval.yaml:2`） | 配置看似可调，实际不生效；倒计时与真实过期时间不一致 |
| 旧审批残留仍在渲染 | 本机会话 JSONL 有 `approval_required` 379 条 / `approval_resolved` 377 条；`apps/desktop/agents/general/surface/approval-timeline.ts:12-85` 仍在读取并给工具卡挂 `awaitingApproval`；`apps/desktop/agents/general/surface/index.tsx:19-21,57-70` 仍调用 | 历史审批显示成「等待审批」的假状态 |
| 旧审批 UI 重复/死代码 | `apps/desktop/src/trust/ApprovalCenter.tsx`（与抽屉重复列待办）、`apps/desktop/src/approval/ApprovalDialog.tsx`（仅测试引用）、`InlineApprovalCard.tsx`（与 `ApprovalCard` 重复包装）、`ApprovalCard.tsx:17-20` 与 `runtime-action-router.ts:235-238` 两处 shell 可记忆判定 | 多处文案/倒计时/风险徽标各自一套 |

### 1.2 审计与内容存储现状

| 现象 | 代码物证 | 真实数据量（盘点） |
| --- | --- | --- |
| 每个动作固定写 `action.allowed` + `action.executed` 两行 | `apps/desktop/electron/main/security/runtime-action-router.ts:595-647`；`edit` 额外先请求一次 `read` 授权（`packages/agent-host/src/coding-tools.ts:205-231`） | 本机 `audit.db` 约 36 MB / 18,596 行；`workspace-file.read` 9,505 行占绝大多数（聚合 `event_count` 84,394 次） |
| 审计写入含 ≤512 字符 payload 片段 | `packages/approval/src/gate.ts:57-63`（`summarizePayload`）；`packages/approval/src/proposal.ts:44-47`；`packages/approval/src/audit.ts:527-530` | 对旧 `bash/write/edit` proposal 可能留下命令/内容开头片段 |
| `tool.local.*` 同时写审计库和结构化日志 | `apps/desktop/electron/main/security/tool-audit.ts:68-94` | 双写；日志中也有本地拒绝/失败信息 |
| 内容真正重复在 Pi 会话 JSONL | `packages/agent-host/src/pi-sdk-runtime.ts:282,496`（`<dataDir>/pi-agent/sessions`）；`packages/agent-host/src/knowledge-redaction.ts:9-11,62-175,253-303`（只剥离 knowledge/document 图片，其余全量落盘） | 185 个 JSONL 约 35 MB：`write.content` 236 次、`edit.edits` 70 次、`read` 结果 775,590 字符、`bash` 输出 509,980 字符 |
| 审计导出忽略筛选并附带日志 | `apps/desktop/src/audit/AuditView.tsx:147-164` 传了筛选后的 JSONL，但 `apps/desktop/src/App.tsx:511-522` 忽略参数，改调 `api.diagnostics()` 拉全量 audit + logs | 导出始终是全库，不是当前筛选 |
| 审计 UI 只有 3 个筛选，无资源/会话/任务/日期维度 | `apps/desktop/src/audit/AuditView.tsx:40-333`；`apps/desktop/src/audit/audit-query.ts:81-82` | 存储层已支持多维下推（`apps/desktop/electron/main/ipc.ts:4976+`、`packages/approval/src/audit.ts:117-145`），UI 没暴露 |

### 1.3 诊断结论

1. 权限问题不是「弹窗太多」，而是**边界和弹窗对象错了**：区内直通已成立，真正需要治理的是越界写、高危目标、外部工具与 shell；同时要消灭「批了也读不了」的白弹。
2. 审批必须收口为**一个决策引擎**；`ApprovalGate` 只保留「待决状态 + 审批 UI 传输」职责，不再做第二套策略判断。
3. 审计必须分为**安全审计（决策元数据）**与**会话内容（Pi JSONL，唯一内容载体）**；审计库不再承担内容备份。

## 2. owner 定稿的信任边界

### 2.1 信任域与非信任域

| 目标 | 读（read/ls/grep/find） | 写/改/删/移动（write/edit/delete/move） | 说明 |
| --- | --- | --- | --- |
| 当前会话工作区（canonical `workspaceRoot`） | 免审 allow | 免审 allow | 默认信任域；`plan` 模式仍只读。`delete`/`move` 同样免审，但受原子写与对象身份护栏约束 |
| 当前会话的 `input/` 只读输入与 `scratch` | 免审 allow | `scratch` 内部允许；`input` 只读 | 沿用 TaskGrant 的 `inputRoots`/`scratchRoot` |
| 已加入的信任目录 | 免审 allow | 免审 allow | 设置或审批卡显式添加，可撤销；高危目录永远不能成为信任目录 |
| 未授权外部目录读 | 免审 allow（只读） | — | 兑现 2026-12-01 口径，不再弹窗，也不再被本地守卫以 `OUTSIDE_WORKSPACE` 拒绝 |
| 未授权外部目录写 | — | 弹一次 App 内确认：`拒绝` / `仅本次` / `信任此目录` | **不硬拒绝**；批准后执行并写安全审计 |
| 其他智能体工作区 / 其他项目目录 | 按外部读 allow | 按外部目录写确认处理 | 额外提示「可能影响项目 <项目名> / 其他智能体 <agentId>」；用户可允许 |
| 高危目录 / 高危凭据目标 | 高危二次确认（每次必问） | 高危二次确认（每次必问） | **不硬拒绝**；不能加入信任目录、不能「本会话允许」、红色警示、必须二次点击确认 |
| 平台保留目录 `.sparkii`、工作区根本身/父目录、符号链接/junction/硬链接别名、灾难命令 | 按现有规则拒绝 | 硬拒绝 | 这些不是「高危确认」可放行的对象 |

### 2.2 高危目录清单（高优先级判定，覆盖信任目录/外部目录判断）

判定顺序：**硬拒绝 → 高危 → 已授权工作区/信任目录/只读外部/记忆授权 → 普通 ask**。高危判定对读与写都生效，且每次动作重新按 canonical 路径计算，不缓存。

1. **应用自身数据与程序文件**
   - `<dataDir>`（默认 `%LOCALAPPDATA%\SparkiiDesktop\data`，`apps/desktop/electron/main/paths.ts:11-16`）：包含 `settings.json`、`keyring`、`sessions.db`、`audit.db`、`pi-agent/sessions`、平台票、更新目录等；
   - `%LOCALAPPDATA%\SparkiiDesktop` 下除 `<dataDir>` 以外的应用目录、`%APPDATA%\SparkiiDesktop`；
   - 安装目录：`dirname(process.execPath)`、`process.resourcesPath`。
2. **系统目录**：`C:/Windows`、`C:/Program Files`、`C:/Program Files (x86)`、`C:/ProgramData` 及其后代（读取如系统 DLL 同样按高危确认，不静默放行）。
3. **启动项**：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup`、`%ProgramData%\Microsoft\Windows\Start Menu\Programs\StartUp`，以及 shell 命令中出现 `reg add ...\\CurrentVersion\\Run`、`schtasks /create`、`sc create` 等启动项写入模式。
4. **shell 配置**：`.bashrc`、`.bash_profile`、`.bash_login`、`.profile`、`.zshrc`、`.zprofile`、`.zshenv`、`.config/fish/**`、PowerShell profile 文件（`Microsoft.PowerShell_profile.ps1` 等）、`.gitconfig`、`.npmrc`。
5. **凭据目录与信任锚文件**（沿用 `packages/approval/src/security/trust-anchor.ts:1-23,48-63` 的名单并扩展目录）：`~/.ssh/**`、`~/.aws/**`、`~/.gnupg/**`、`~/.config/gcloud/**`；`.env` / `.env.*`、`.git-credentials`、`.netrc`、`.pypirc`、`.mcp.json` / `mcp.json`、`id_rsa` / `id_ed25519`、`.git/hooks/**`、`.git/config`、`.codex/**`、`.cursor/**`、`.claude/**`；以及 shell 命令中出现 `cmdkey`、`vaultcmd`、读取凭据管理器/SSH 私钥的模式。
6. **高危 shell 命令**（`apps/desktop/electron/main/security/action-normalizer.ts:54-103`）：现有 `HIGH_RISK_PROCESS`（`rm -rf`、`git reset --hard`、`drop table/database`、`mkfs`、`format` 等）与 `git push` 等远端写；都走高危二次确认。真正灾难性的模式（`mkfs`、`format X:`、`dd of=/dev/*`、对根/家目录/盘符的 `rm -rf`）仍由 `CATASTROPHIC_TARGET_RULE` 硬拒绝。

### 2.3 写操作原子落盘、预览与备份

- 所有结构化写（`write`/`edit`）在 Main `apps/desktop/electron/main/security/workspace-executor.ts:359-398` 的 `atomicWrite` 中执行：同目录临时文件 `.<basename>.sparkii-<uuid>.tmp` → `writeFile` → `fsync` → `rename` 替换；失败清理临时文件，原文件不变。
- 覆盖已有文件前生成备份（新增 `apps/desktop/electron/main/security/workspace-backup.ts`，由 `workspace-executor.ts` 在 `rename` 前调用）：
  - 备份路径：`<dataDir>/workspace-backups/<sessionId>/<actionId>/<target 相对工作区或盘符的路径>`；
  - 备份失败则中止写入（返回 `BACKUP_FAILED` / `IO_FAILED`），不触碰目标文件；
  - 备份保留 **7 天**，Main 启动后 8 秒空闲清扫过期备份（在 `apps/desktop/electron/main/index.ts` 启动流程注册）。
- 覆盖已有文件的审批卡展示旧文件摘要与预览（文本前 20 行 / 编辑 diff 摘要）；区内直写不弹卡，但 tool result 返回 `details.backupPath`，会话 JSONL 工具结果只记录元数据。
- 删除/移动沿用 `workspace-executor.ts:456-530` 的 reparse/hardlink/身份校验；对目录删除继续做树围栏（`workspace-tree-fence.ts`）。

## 3. 目标架构

### 3.1 单一决策引擎（Main 唯一权威）

保留并扩展现有 `RuntimeActionRouter`（`apps/desktop/electron/main/security/runtime-action-router.ts`）作为唯一决策引擎；所有模型工具调用（本地工具、memory 工具、connector 工具、外部工具）都先经过 Main 的 `requestAction` → `ActionNormalizer.normalize` → `evaluatePolicy`，输出只有 `allow | ask | deny`。

收口方式：

| 现有路径 | 收口后的路径 |
| --- | --- |
| 本地工具 `requestAction`（`packages/agent-host/src/coding-tools.ts`、`workspace-tools.ts`、`tool-registry.ts`、`memory-tools.ts`） | 继续走 `requestAction`，接入新的信任边界与记忆层级 |
| 连接器/外部工具 `propose`（`packages/agent-host/src/pi-runtime-tools.ts:155-160`） | 非 read 工具改为 `requestAction`（`runtime-actions.ts` 信封）；Main 在 `ActionNormalizer` 用 `externalToolDescriptors`（`apps/desktop/electron/main/security/action-normalizer.ts:228-253`）生成 action，统一走 `evaluatePolicy`；审批仍由 `ApprovalGate`/broker 作为 UI 传输，但不再直接决定 allow |
| `report.export`（`packages/connectors/src/report/index.ts`、`ipc.ts:4820-4931`） | 作为 `approvalClass: human_required` 的工具进入引擎；批准后执行阶段仍在 `connector-action-executor.ts` 中弹保存对话框并绑定真实保存路径 |
| `memory_forget`（`apps/desktop/electron/main/memory/tools.ts:76-113`） | 新增 capability `memory.write` 与 `ResourceKind: 'memory'` 的描述符，进入同一引擎；`memory_remember/memory_search` 作为平台可信规则 allow（仍走 `handleMemoryToolAction` 执行体） |
| `workflow.approval` 业务流程人工步骤、渲染层 `requestExportReport`（`ipc.ts:4143-4175`） | 保留 broker 人工确认语义；不冒充模型工具 capability 审批；审计仍按安全审计字段记录元数据，不再写 payload 正文 |
| `auto_review` 隐藏 Reviewer（`shell-reviewer.ts`、`reviewer-policy.ts`、`runtime-action-router.ts:352-454`） | 随 `permissionMode` 撤掉而删除；shell 只保留「安全命令自动放行 / 普通危险命令 ask / 高危二次确认 / 灾难硬拒绝」 |

关键实现落点：

- 新增/扩展规则模块：
  - `packages/approval/src/security/types.ts`：`ResourceScope` 增加 `trusted`、`high-risk`；`ResourceRef` 增加 `highRisk?: 'app-data' | 'system' | 'startup' | 'shell-config' | 'credentials'`；`PolicyOutcome` 增加 `risk?: SecurityRisk` 与 `memoryEligible?: 'session-shell' | 'session-tool' | null`。
  - 新增 `packages/approval/src/security/high-risk.ts`：导出 `classifyHighRiskTarget(canonicalPath, context)` 与 `isHighRiskShellCommand(command)`，数据源为 §2.2 清单和 `apps/desktop/electron/main/security/windows-platform.ts:277-310` 的根目录集合。
  - `packages/approval/src/security/policy.ts`：删除 `strictWorkspaceBoundaryRule` 的 profile 分支（`workspaceBoundary` 配置退役），按 `scope === 'workspace' | 'trusted'` 允许 CRUD、`external` 读允许、写进入 ask、`high-risk` 返回 `ask` + `risk: 'high-risk'`；`critical`/hard-deny 仍 deny。
  - `apps/desktop/electron/main/security/action-normalizer.ts`：`classifyPath` 输出 `scope: 'trusted' | 'high-risk' | ...` 与 `highRisk` 分类；`classifyShellCommand` 增加 `safe: boolean` 与 `highRiskCategory`；描述符增加外部工具资源提取（`resourceArgs` / connector target id）与 `memory_forget` 描述符。
  - 新增 `apps/desktop/electron/main/security/shell-command-safety.ts`：安全命令判定（见 §3.4），由 `classifyShellCommand` 调用；安全判定只是**减少确认的 UX 规则**，不是安全边界，所有命令最终仍由 `hostShell.run` 的 Job Object、环境清洗、超时与工作目录兜底。
  - 新增 `apps/desktop/electron/main/security/connector-action-executor.ts`：从 `ipc.ts:4800-4950` 抽出 connector/external 工具审批后的执行（CapabilityGateway lease → `rt.executor.execute` → 目标校验与审计），由 router 的 `execute` 回调调用。
- `RuntimeActionRouter` 决策顺序（固定）：

```text
1. TaskGrant / lifecycle / owner / runtime origin 校验（失败 → deny）
2. ActionNormalizer 从 Main 可信描述符重建 action（身份、资源、payload hash、risk）
3. 硬拒绝：plan 模式、platform not ready、灾难命令、工作区根/父目录、.sparkii、
   reparse/hardlink、非法目标、身份/父链变化（deny）
4. 高危目标（含高危目录/凭据/shell 高危命令）→ ask(strong)，跳过一切记忆与信任
5. 信任域：workspace / trusted 目录 CRUD 与只读搜索 → allow；
   external 只读 → allow；安全 shell 命令 → allow；平台可信 memory 读/写 → allow
6. 审批记忆：本会话同类授权 → allow（仅非高危、且目标仍满足原 scope）
7. Profile requireApproval / 外部写 / 非安全 shell / memory_forget → ask（带记忆选项）
8. 其余 → deny（策略默认拒绝）
9. 执行前重新校验 target identity / parent / payloadHash；通过后执行
```

- `ApprovalGate` 继续作为待决状态机与 `sparkii:decideApproval` 状态载体；**不再写 `proposal.created` 的 payload 摘要正文**，工具动作的审计事件由引擎写（见 §4）。
- `RuntimeActionRouter` 不再保留 `allowShellExecution` 依赖 `hostShellReport` 的隐式分支（`ipc.ts:557`、`runtime-action-router.ts:505-513`）；shell 可用性仍由 `platformReadyFor`（`apps/desktop/electron/main/runtime.ts:463-472`）和 `hostShellReport` 判定，shell 不可用时返回 `platform.shell-unavailable` deny。

### 3.2 审批记忆层级

| 层级 | 生命周期与存储 | 适用范围 | 关键键值 | 失效/撤销 |
| --- | --- | --- | --- | --- |
| 一次（once） | 仅当前动作 | 所有 ask（含高危二次确认） | `actionId` | 执行/拒绝/超时即失效 |
| 本会话（session） | Main 内存 Map，不写 JSONL、不写 settings、不跨重启 | 非高危的普通 shell 命令（`本会话允许普通 Shell`）；非高危 connector/外部工具写（`本会话允许此工具`） | shell：`sessionId + 'shell'`；工具：`sessionId + toolName + resourceKey`（有 target 资源时用目标 ID，无资源目标时不提供本会话记忆，只提供一次） | 会话关闭/删除、app 退出、grant 撤销；每次仍重新做高危与目标校验 |
| 信任目录（持久） | `apps/desktop/electron/main/settings.ts` 的 `AppSettings` 新增字段（落盘到 `settings.json`）：`approvalTrustedDirs: Array<{ path: string; addedAt: number; source: 'settings' \| 'approval-card' }>` | 该目录下非高危的读/写/改/删/移动 | canonical path（Windows 大小写不敏感） | 设置页撤销后下一次动作立即重新判断；目录变成 reparse/hardlink 或被移动时按新 canonical 路径重新判定 |

- 未授权外部目录写卡片提供 `拒绝` / `仅本次` / `信任此目录`，不提供「本会话允许此目录」按钮，严格保留 owner 定稿的两档授权（一次或持久目录）；「本会话允许此类」用于 shell 与外部工具的**品类记忆**。
- 高危动作**永远不出现**「本会话允许」与「信任此目录」按钮；即使目录已被信任，只要动作目标命中高危清单，仍每次弹高危二次确认。
- 信任目录写入前校验：拒绝添加文件系统根、盘符根、用户主目录根、高危目录本身、工作区根及其父目录；若信任目录后来包含高危子路径，高危检查优先。
- 信任目录设置入口：新增 `apps/desktop/src/shell/SettingsPermissionsPane.tsx`，在 `SettingsView.tsx` 的 `PANE_GROUPS` 新增 `permissions`（标签「权限与审批」）；IPC 新增 `sparkii:listTrustedDirs` / `addTrustedDir` / `removeTrustedDir`（`apps/desktop/electron/main/ipc.ts`），新增/移除均写安全审计 `trust-dir.added` / `trust-dir.removed`。

### 3.3 高危二次确认

- 由统一引擎按 `risk === 'high-risk'` 驱动，不再读取已退役的 `highRiskDoubleConfirm` 配置；高危二次确认是平台不可关闭的规则。
- UI 表现（复用 `apps/desktop/src/trust/HighRiskApprovalDialog.tsx`）：
  - 红色警示标题/横幅，文案固定包含「高风险操作，可能影响应用数据/系统/凭据，每次都会再次询问」；
  - 首次点击「允许」只进入 armed 状态，按钮变为「再次确认允许」，第二次点击才提交审批；
  - 不渲染「本会话允许」「信任此目录」按钮；
  - 展示完整目标路径、操作类型、差异/覆盖预览、技术细节（仅元数据，不含文件正文）；
  - 倒计时读该 proposal 的 profile `timeoutMs`（见 §3.5）。
- 高危动作的审计 `risk: 'high-risk'`，`ruleId: 'platform.high-risk-confirm'`；即使批准，「信任目录/本会话」查询也必须先执行高危判定。

### 3.4 通用智能体 shell 启用方案

- 启用路径：`packages/agent-host/src/coding-tools.ts:170-196` 删除 `shellExec` 桩；`bash` 的 `operations.exec` 改为把 `{command, cwd: workspaceRoot, timeoutMs?}` 作为 `RuntimeActionRequest` 发往 Main（`requestAction`），由 Main 的 `process.exec` 路径经 `RuntimeActionRouter` 决策后调用 `rt.security.hostShell.run`（`apps/desktop/electron/main/ipc.ts:631-660`）。
- 已有的 `apps/desktop/electron/main/security/host-shell.ts` 保留：`HostShellRunner.exe` 使用 Windows Job Object（`KILL_ON_JOB_CLOSE` 杀死整棵 Bash 进程树，`host-shell.ts:335`）、环境变量白名单（`host-shell.ts:20-32,100-135`）、输出 128 KiB 上限与超时强杀；`windows-sandbox.ts` 的 AppContainer 研究原型不启用（`runtime.ts:438-450` 注释）。
- 命令分级（新增 `shell-command-safety.ts`，由 `action-normalizer.ts` 调用）：
  - **allow（安全只读）**：无 shell 元字符（`|`、`&`、`;`、`>`、`<`、反引号、`$(`、`||`、换行）的单条命令，且命令名在固定白名单 `pwd / ls / dir / cat / head / tail / wc / grep / rg / find / git status / git diff / git log / git branch（无 -D/-d/-m）/ node --version / npm --version / pnpm --version / python --version / type / where / echo`，且参数目标不在高危目录、不越出信任域（路径参数必须落在当前工作区或信任目录；不认识的动态参数按普通 ask 处理）。
  - **ask（普通确认）**：带管道/重定向/复合命令、未知命令、普通写操作命令、安装依赖等；可提供「本会话允许普通 Shell」。
  - **ask strong（高危二次确认）**：`HIGH_RISK_PROCESS`（`rm -rf`、`git reset --hard`、`drop table/database` 等）、`git push`、访问 §2.2 高危目录/凭据的命令（`cat ~/.ssh/...`、`reg add`、`schtasks` 等）。
  - **deny（硬拒绝）**：`CATASTROPHIC_TARGET_RULE`（`mkfs`、`format X:`、`dd of=/dev/*`、根/家目录/盘符 `rm -rf`）。
- shell 始终在 `workspaceRoot` 工作目录运行，输出在 toolResult 中按会话内容策略截断持久化（§4.2）；每次 allow/ask/deny 都写安全审计元数据（命令摘要只存 `commandSha256` + `commandLength` + `cwd`，不存命令正文）。

### 3.5 UI 收敛

| 保留 | 职责与改动 |
| --- | --- |
| `apps/desktop/src/trust/ApprovalInbox.tsx`（`ApprovalInboxProvider`） | 唯一待决审批状态源；事件订阅/乐观移除/回滚保留；增加 `timeoutMs` 字段从 Main 获取 |
| `apps/desktop/src/trust/ApprovalCard.tsx` | 唯一行内/抽屉卡片组件；按能力显示 `拒绝` / `仅本次` / `本会话允许此类` / `信任此目录`；高危永不显示记忆按钮；覆盖已有文件时展示预览；新增 `claimOnMount?: boolean` 属性承载原 `InlineApprovalCard` 的 claim/release 逻辑 |
| `apps/desktop/src/trust/ApprovalDrawer.tsx` | 全局普通待办汇总（当前会话/其他会话分组）；打开卡片使用同一 `ApprovalCard` |
| `apps/desktop/src/trust/HighRiskApprovalDialog.tsx` | 唯一高危模态；红色警示 + armed 二次确认 + 读 `proposal.timeoutMs` 倒计时；移除 `timeoutMs = 120000` 默认值 |
| `apps/desktop/src/trust/present.ts`、`ApprovalPreviewBlock.tsx`、`types.ts` | 统一视图模型/预览/类型；`present()` 增加 `highRiskCategory` / 记忆按钮许可 |
| `apps/desktop/src/audit/AuditView.tsx` | 保留现有三维筛选 + 分页 + 导出回调；导出只传当前筛选结果 |
| 新增 `apps/desktop/src/shell/SettingsPermissionsPane.tsx` | 信任目录列表、添加、撤销 |

| 删除 | 原因 |
| --- | --- |
| `apps/desktop/src/trust/ApprovalCenter.tsx` 及 `App.tsx:905-915` 的审批中心页 | 与 `ApprovalDrawer` 重复列待办/倒计时；入口改为打开抽屉 |
| `apps/desktop/src/trust/InlineApprovalCard.tsx` | 与 `ApprovalCard` 重复包装；会话面改为直接渲染 `<ApprovalCard proposal={proposal} claimOnMount />`，删除该文件 |
| `apps/desktop/src/approval/ApprovalDialog.tsx`（及仅引用它的旧测试） | 死代码 |
| `apps/desktop/agents/general/surface/approval-timeline.ts` 和 `index.tsx` 中的调用 | 只服务旧 `approval_required/approval_resolved`，历史残留不再绑定工具卡 |
| `apps/desktop/src/trust/PermissionModeSelect.tsx`、`PermissionModeProvider` 在 `App.tsx`/`standard-chat.tsx` 的包裹与选择器、bid-writing 的 `BID_PERMISSION_MODE` 传参 | 撤掉权限模式选择器；会话 `permission_mode` 列保留只读以兼容旧库但不参与决策 |
| `apps/desktop/electron/main/security/shell-reviewer.ts`、`reviewer-policy.ts`、`packages/approval/src/security/permission-mode.ts`、`apps/desktop/electron/main/security/session-permission-mode.ts` 及其 IPC/测试 | `auto_review` 退场后无调用入口，删除死链路；`permissionModes.reviewer` 设置退役 |
| `apps/desktop/src/platform/HomeView.tsx` 的独立待办倒计时列表 | 改为「待你处理 N 项」入口打开 `ApprovalDrawer`，不再维护第二份倒计时/风险展示 |
| `runtime-action-router.ts` 中 Reviewer/circuit breaker 分支与 `ApprovalResolution.choice === 'task'` 旧 scope | 由统一引擎的 session 记忆替代 |

倒计时取值：Main 在 `sparkii:listPendingApprovals`（`apps/desktop/electron/main/ipc.ts:4688`）与 `sparkii:event:approval` 推送时为每个 proposal 附加 `timeoutMs`（取该 session profile 的 `approval.timeoutMs`，如 general 为 300000）；渲染层仅使用 `proposal.timeoutMs`，缺失时使用共享常量 `DEFAULT_APPROVAL_TIMEOUT_MS = 300_000`（定义在 `packages/approval/src/proposal.ts` 或 `types.ts`），不得出现 120000 硬编码。真实过期仍由 `ApprovalGate.expire`（`packages/approval/src/gate.ts:117-126`）与 broker timer（`workflow.ts:114`）按同一 profile timeout 执行。

导出修复：`apps/desktop/src/App.tsx:511-522` 的 `exportAudit(jsonl)` 改为直接用传入的筛选后 `jsonl` 下载，删除 `api.diagnostics()` 调用；`AuditView.exportJsonl`（`AuditView.tsx:147-164`）已按当前 `filter` 无分页查询并序列化，保持该语义。`sparkii:diagnostics` 只保留给诊断页/日志，不参与审计导出。

### 3.6 关键取值与歧义消解

| 项 | 取值 |
| --- | --- |
| 审批超时 | 取 profile `approval.timeoutMs`；未知/缺失兜底 `DEFAULT_APPROVAL_TIMEOUT_MS = 300_000` |
| 会话内容 TTL | `SESSION_CONTENT_TTL_DAYS = 30` |
| 单条工具结果持久化上限 | `SESSION_TOOL_RESULT_MAX_BYTES = 256 * 1024`（read 与 bash 一致） |
| bash 命令持久化上限 | `SESSION_BASH_COMMAND_MAX_BYTES = 64 * 1024` |
| 写前备份保留 | `WORKSPACE_BACKUP_TTL_DAYS = 7` |
| 安全审计保留 | `AUDIT_RETENTION_DAYS = 90`、`AUDIT_MAX_ROWS = 50_000`（沿用 `audit.ts:108-109`） |
| 信任目录存储键 | `settings.json` 的 `approvalTrustedDirs` |
| 其他智能体工作区判定 | 目标位于 `<Documents>/Sparkii/workspaces/<agentId>/<key>` 且不属于当前会话工作区（`ipc.ts:3078,3193-3199`） |
| 会话级记忆键 | shell：`sessionId + 'shell'`；工具：`sessionId + toolName + resourceKey`；高危永不进入记忆 |

## 4. 审计分层设计

### 4.1 安全审计（audit.db）

定位：安全审计只回答「谁在什么边界上被允许/拒绝/询问」，不保存业务正文，不做内容备份。

字段（在现有 `audit` 表 `packages/approval/src/audit.ts:61-78,232-259` 基础上新增两列）：

| 字段 | 来源/取值 | 约束 |
| --- | --- | --- |
| `id`, `ts` | 现有 | 保留 |
| `actor` | 主体 userId / `agent` / `system` | 保留、脱敏 |
| `action` | 见下方事件表 | 仅决策/安全事件 |
| `resource` | canonical 路径、工具名、外部目标 ID、connector 名 | 允许路径元数据，不含文件内容 |
| `decision` | `allowed` / `approved` / `denied` / `expired` / `failed` | 保留 |
| `rule_id` | 规则 ID（如 `platform.high-risk-confirm`、`workspace.read`、`approval.timeout`） | 必填 |
| `capability` | 统一 capability | 保留 |
| `payload_hash` | canonical action payload 的 sha256（`proposal.ts:33-43`） | 只存哈希，不可逆 |
| `payload_summary` | 仅白名单元数据：`ruleId + reason`；shell 为 `{commandSha256, commandLength, cwdKey}`；不存命令/文件内容/payload JSON | **永不存正文**；`proposal.created` 不再调用 `summarizePayload` |
| `session_id`, `task_id`, `action_id` | 关联字段 | 保留 |
| `platform`, `sandbox_version` | 平台与外壳版本（保留 `HOST_SHELL_VERSION`） | 保留 |
| `risk`（新增） | `read` / `write` / `high-risk` | 索引可选；P1 迁移加列 |
| `scope`（新增） | `workspace` / `trusted` / `input` / `scratch` / `external` / `high-risk` / `system` | P1 迁移加列 |
| `event_count`, `first_ts`, `coalesce_key` | 现有聚合字段 | 仅保留给历史读聚合；新区内 CRUD 不再新增 |

安全审计事件表（统一由决策引擎/信任目录设置写入）：

| 事件 `action` | 触发 | 行数约束 |
| --- | --- | --- |
| `action.ask` | 引擎产生 ask（含高危、外部写、非安全 shell、memory_forget） | 每次 ask 1 行 |
| `action.approved` | 用户批准（一次/会话/信任目录） | 仅 ask 已落库后批准时 1 行；可与 `action.ask` 成对 |
| `action.denied` | 策略 deny / 用户拒绝 / 超时 / 任务撤销 / 目标变化 | 每次拒绝 1 行 |
| `action.allowed` | 无需 ask 但越过工作区/信任域的 allow（外部只读、安全 shell、平台可信 memory 写） | 每次 1 行 |
| `action.failed` | 已放行的边界/审批动作执行失败（写盘失败、connector 执行失败等） | 每次失败 1 行 |
| `trust-dir.added` / `trust-dir.removed` | 设置或审批卡修改信任目录 | 每次 1 行 |
| `approval.session-granted` | 用户选择本会话允许（shell/工具） | 每次授予 1 行 |
| `tool.local.denied` / `tool.local.failed` | 本地守卫拒绝/失败（保留现结构，`tool-audit.ts:44-78`） | 每次拒绝/失败 1 行；**不再镜像到 `sparkii.log.jsonl`** |
| `tool.local.unaccounted` | Pi `tool_execution_end` 发现未进入 Main 记录的未知/阻断调用（P2） | 每次 1 行，仅元数据 |

**行数规则（否定式验收的核心）：**

1. 工作区/信任目录内成功的 `read` / `ls` / `grep` / `find` / `write` / `edit` / `delete` / `move` / `workspace-file.*` 写 **0 行**安全审计；失败与拒绝仍写 `action.failed` / `action.denied` / `tool.local.*`。
2. 不再写 `action.allowed` + `action.executed` 双行；成功执行不再追加 `action.executed`（成功结果由会话 JSONL / toolResult 承载）。一次 ask 被批准最多产生 `action.ask` + `action.approved` 两行；拒绝最多 `action.ask` + `action.denied` 两行。
3. `workspace-file-service.ts:193-201,247-256` 的 allowed 行停止写入，只保留 deny/failed 行；`artifacts/pipeline-principal.ts:144-180` 的产物来源审计保留为业务 provenance 但只含路径/大小/哈希元数据，无正文。
4. `tool.local.*` 从 `apps/desktop/electron/main/security/tool-audit.ts:68-94` 删除 `logger.log` 镜像，仅保留审计库写入（失败吞错行为保留）。
5. `ApprovalGate` 工具动作不再写 `proposal.created` 的 payload 摘要；业务 workflow 人工步骤保留 `proposal.*` 事件名，但 `payload_summary` 只写 `toolName/target` 元数据，不写 payload 正文。
6. 保留策略维持 `90 天 / 50,000 行`（`audit.ts:108-109`），超出部分按现有 `archive()` 搬到 `<dataDir>/archive/audit-archive-YYYY-MM.db`（`audit.ts:776-852`）；归档文件不静默删除；归档库沿用同一脱敏与无正文字段规则，历史归档不重写，新归档带 `risk/scope` 列。

### 4.2 Pi 会话 JSONL 为唯一内容载体

- 内容载体：`<dataDir>/pi-agent/sessions/<timestamp>_<session-id>.jsonl`（`pi-sdk-runtime.ts:282,496`）。对话正文、工具调用与结果只在这里保存（仍执行现有 knowledge/document 脱敏 `knowledge-redaction.ts`）。
- 统一内容策略模块：新增 `packages/agent-host/src/session-content-policy.ts`，提供纯函数 `redactSessionEntryForPersistence(entry, now)`；在 `packages/agent-host/src/knowledge-redaction.ts` 的 `wrapSessionManagerPersistence` 序列化/`getBranch` 路径中先调用它；Main 的 `apps/desktop/electron/main/knowledge-scrub.ts` 清扫路径复用同一纯函数做历史迁移。仅在写盘/回放副本上处理，**不改变当轮模型可见消息**（除超长结果的现有工具层限制外）。

具体规则：

| 内容 | 持久化规则 | 取值 |
| --- | --- | --- |
| `write` toolCall arguments | 去掉 `content`，写引用：`{ path, sha256, bytes, lineCount, redacted: true }` | 不存文件正文 |
| `edit` toolCall arguments | 去掉 `edits` 原文，写引用：`{ path, sha256Before, sha256After, bytesBefore, bytesAfter, edits: [{ range: { startLine, endLine }, oldTextSha256, newTextSha256, oldBytes, newBytes }] }` | 只留 path + hash + 行范围 |
| `write`/`edit` toolResult | 只保留结果元数据（ok/path/bytes/backupPath），不重复任何文件内容 | — |
| `read` toolResult | 保留正文供回放，但单条上限 256 KiB；超过时截断为头部 + `{truncated:true, totalBytes, sha256}` | `SESSION_TOOL_RESULT_MAX_BYTES = 256 * 1024` |
| `bash` toolCall | `command` 文本上限 64 KiB；超过时截断并附 `{commandSha256, commandLength, truncated:true}` | `SESSION_BASH_COMMAND_MAX_BYTES = 64 * 1024` |
| `bash` toolResult | 输出文本上限 256 KiB；超过时截断并附 `{truncated:true, totalBytes, sha256}` | `SESSION_TOOL_RESULT_MAX_BYTES = 256 * 1024` |
| `read` / `bash` 内容 TTL | 写入时间超过 30 天后，清扫把 `read` 结果正文、`bash` 命令与输出正文替换为 `{redacted:'ttl-expired', sha256, bytes, note:'内容已过 TTL，需要时重新读取/执行'}`；call/result 结构保留 | `SESSION_CONTENT_TTL_DAYS = 30` |
| `knowledge` / `document` | 维持现有剥离（`knowledge-redaction.ts:9-11,62-175`） | 不变 |
| 旧审批 custom entry | `approval_required` / `approval_resolved` 不再写、不再渲染；`packages/agent-host/src/session-catalog.ts:127-135` 与渲染投影 `apps/desktop/src/surface/normalize.ts:63-84` 过滤未知/旧审批 entry；P2 清扫从历史 JSONL 移除这两类 custom entry | 见下方迁移 |

### 4.3 历史残留迁移

1. **安全审计迁移（P1）**：`packages/approval/src/audit.ts` 打开数据库时按现有 `audit_migrations` 表登记并执行 `2026-12-24-audit-v2`：
   - `ALTER TABLE audit ADD COLUMN risk TEXT`、`ADD COLUMN scope TEXT`（幂等，参考 `coalesce_key` 迁移方式 `audit.ts:77-78,273-277`）；
   - 旧 `proposal.created` 行（含历史 `bash/write/edit/read/ls` 等）把 `payload_summary` 改写为 `legacy-proposal:<toolName>:<payloadHash 前 16 位>`，去掉可能的 512 字符 payload 片段；保留行本身与时间戳，继续受 90 天/5 万行归档约束；
   - 旧 `action.allowed` / `action.executed` 历史行不删除、不改写，随保留策略自然归档；新写入按 §4.1 规则。
2. **会话 JSONL 迁移（P2）**：扩展 `apps/desktop/electron/main/knowledge-scrub.ts`（现有原子重写、路径锁、rename 失败 fallback 保留）：
   - 历史 `write`/`edit` 工具调用参数按 §4.2 引用化；
   - 历史 `read`/`bash` 结果按 256 KiB 上限截断；早于 30 天的内容替换为 TTL 标记；
   - 历史 `approval_required` / `approval_resolved` custom entry 从 JSONL 移除（若文件被占用，记录 `knowledge-scrub.sweep` 错误到 error-store，下次启动重试；读取投影始终过滤，不依赖清扫成功）。
   - 迁移在 Main 启动后 8 秒空闲 `KnowledgeScrubber.sweep()`（`index.ts:277-283`）执行，并在打开历史会话文件前对该文件补一次内容策略清扫；清扫失败不阻塞打开会话，但记录错误与日志。
3. **旧数据兼容**：
   - `settings.json` 中旧键 `approvalTimeoutMs`、`permissionModes.reviewer` 读取时忽略，不报错；下一次保存移除；
   - profile `security/approval.yaml` 的 `autoApprove`、`highRiskDoubleConfirm`、`defaultPermissionMode`、`allowedPermissionModes`、`workspaceBoundary`、`mode` 退役：schema 读取时忽略并给默认值（不再校验未知旧字段为失败），新写配置模板只保留 `requireApproval`、`timeoutMs`；
   - `chat_sessions.permission_mode` 列保留（数据库迁移兼容），查询值一律按 `ask` 语义处理，不再写 `setChatPermissionMode`；
   - `audit.db` 旧库首次打开自动迁移；旧归档库不重写，查询兼容缺失列为 `undefined`；
   - Pi 会话 JSONL 版本仍为 3，引用化后的 argument JSON 保持合法 JSON 对象，Pi `SessionManager.open`/renderer 投影均可读取。

## 5. Pi 1.11.0 升级后可用的 hook（见 PR #166 正文）

| 能力 | 用不用 | 怎么用 / 为什么不用 |
| --- | --- | --- |
| `tool_call`（执行前，可 block/改 `event.input`） | **不用** | 权限决策只在 Main 决策引擎做，禁止在 Pi extension 形成第二道审批闸；修改输入会破坏真实 toolCall 参数与审计 `payloadHash` 的对应关系 |
| `tool_result`（执行后可替换结果） | **不用** | 替换会改变模型可见结果；内容瘦身只在 `wrapSessionManagerPersistence` 写盘副本上做（§4.2），不截断模型本轮完整读取/执行结果 |
| `tool_execution_end`（被拦截/中止/未知工具也触发） | **用（P2）** | 在 `packages/agent-host/src/pi-sdk-runtime.ts` 的扩展工厂注册：当调用结束且 `event.isError` 为真、且该调用未进入任何工具 `execute`（例如未知工具/被阻断）时，通过 RPC 通知 Main 写一条 `tool.local.unaccounted` 元数据审计（toolName/errorCode/sessionId，不含正文）。已知本地工具的错误继续走现有 `reportToolOutcome`（`tool-audit.ts`），不重复记账 |
| `ToolDefinition.annotations`（`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`） | **用（P2）** | 在 `coding-tools.ts`、`workspace-tools.ts`、`tool-registry.ts`、`memory-tools.ts` 为每个工具定义补充 annotations（read/ls/grep/find/memory_search：readOnly+tidempotent；write/edit/move：idempotent、非只读；delete/memory_forget：destructive；bash/外部写：destructive + openWorld）。仅作为工具元数据与契约测试锚点：Main 的 `action-normalizer.ts` 可信描述符仍是唯一决策来源，测试断言 annotations 与描述符不矛盾，防止未来新增工具漏标 |
| `ToolDefinition.directCallError` | 不用 | 当前 loadout 外的直接调用由现有错误即可；不做提示工程扩展 |
| `ctx.ui.confirm/select/input` 与 `blockedKind` | 不用 | utility 进程无 UI（`hasUI` 在无头运行不可用），且审批 UI 全部由 renderer 的 `ApprovalInbox` 承载；`blockedKind` 只服务终端 TUI 状态上报 |
| `pi.appendEntry` | 不再写审批 entry | workflow/knowledge 的现有 custom entry 保留；新建 `approval_required/approval_resolved` 的路径彻底删除 |
| `pi.appendUsage` / `after_provider_response` / `before_provider_headers` | 不用 | 成本/供应商观测不属于本设计的审批与安全审计范围 |
| `pi.registerPendingNamespace` / `prepareLoadout` / `reachesTools` / `ctx.executeTool` / `parentToolCallId` | 不用 | codemode/MCP 未启用；统一引擎按每个已注册工具描述符判定，不引入延迟命名空间审批；`ctx.executeTool` 会产生旁路工具调用，禁止用于绕过 Main |
| `SessionManager.getCustomSessionDir()` / 延迟创建目录 | **已适配并保留** | `knowledge-redaction.ts:277-303` 覆盖 `_persist`/`_rewriteFile` 时显式 `mkdirSync(dirname(sessionFile), { recursive: true })`；新增内容策略复用同一包装，回归测试覆盖首次写盘自动建目录 |

## 6. 错误处理与失败模式

| 场景 | 行为 | 审计/UX |
| --- | --- | --- |
| 写盘临时文件创建/写入/fsync/rename 失败 | `workspace-executor.ts` 清理临时文件；原文件不变；返回 `IO_FAILED`；不留下半截文件 | 边界/审批动作写 `action.failed`；区内动作写 `tool.local.failed`；审批卡/工具结果给出可重试错误 |
| 覆盖已有文件前备份失败 | 在 `rename` 前中止，返回 `BACKUP_FAILED`，目标文件保持原字节 | `action.failed`（含 path/rule），不执行替换；用户可重试或改用新文件名 |
| 放行路径的安全审计写入失败（外部写/高危/shell/审批动作） | **fail closed**：不执行，返回 `AUDIT_FAILED`（沿用 `runtime-action-router.ts:595-604` 语义） | 记录 logger error；不创建待执行动作 |
| ask 或审批决定审计写入失败 | ask 不弹窗，直接返回 `AUDIT_FAILED` deny；审批决定写入失败视为审批失败，不执行 | 拒绝类审计写入失败只吞错并 logger，不影响「不执行」决定（沿用 `auditDenial` 语义） |
| 区内/信任目录常规 CRUD 失败 | 无安全审计成功依赖；失败仍写 `action.failed`/`tool.local.failed`（best effort） | 工具返回真实错误；不影响审批引擎可用性 |
| 审批超时 / 任务撤销 / 目标变化 | `ApprovalGate.expire` 按 profile timeout 置 `expired`；broker 返回拒绝；执行前 `revalidate` 发现 target/parent/payloadHash 变化返回 `TARGET_CHANGED`/`APPROVAL_INVALIDATED` | 写 `action.denied`（decision `expired`/`denied`，rule 对应）；UI 移除 pending 卡并提示超时/失效 |
| 高危确认被取消或窗口关闭 | 保持 pending 直到超时或拒绝；不自动放行；armed 状态随对话框关闭复位 | 不写 `action.approved`；超时写 `action.denied` |
| 信任目录添加非法目标（根/主目录/高危目录/文件不存在） | IPC 返回结构化错误，不写 settings | 不写 `trust-dir.added`；设置页提示原因 |
| 信任目录被删除/移动/变为 reparse | 每次动作重新 inspect canonical 路径；不再符合信任规则则回到外部/高危判定 | 外部写重新弹确认；高危命中仍强制二次确认 |
| 会话目录不存在（Pi 1.8+ 首次写盘延迟建目录） | `wrapSessionManagerPersistence` 在 `_persist`/`_rewriteFile` 前 `mkdirSync(...recursive:true)`；失败抛出并记录 error-store | 不写未脱敏内容；用户看到会话保存失败错误 |
| 会话文件被占用导致 scrub/迁移 rename 失败 | 沿用 `knowledge-scrub.ts:105-159` 的有限重试 + 就地重写 fallback；仍失败返回失败清单并写 error-store + 结构化日志；下次启动重试 | 不损坏 JSONL；读取投影过滤旧审批 entry，UI 不受影响 |
| 序列化内容策略遇到未知 entry/工具参数形状 | 纯函数 fail-safe：只剥离可识别内容字段；无法计算哈希/识别时用 `{redacted:'serialize-error'}` 标记并写 error-store，**绝不**把原始 `content`/`edits` 落盘 | 不阻塞工具执行；错误可见 |
| 旧数据/旧配置/旧会话打开 | 按 §4.3 忽略退役字段、迁移 audit/JSONL、过滤旧审批 entry；迁移幂等，重复启动不重复改写 | 不崩溃；旧审计/历史会话仍可查看（旧审批条目不再显示为待审批） |

## 7. 分阶段实施切分与否定式验收

### 阶段总览

| 阶段 | 范围 | 主要落点 |
| --- | --- | --- |
| **P0** | 信任边界落地、单一决策引擎、审批记忆、高危二次确认、其他智能体工作区提示、原子写+备份、shell 启用、UI 收敛、撤掉 permissionMode 与死配置、旧审批 entry 不再渲染 | `policy.ts`、`action-normalizer.ts`、新增 `high-risk.ts`、`shell-command-safety.ts`、`approval-memory.ts`；`runtime-action-router.ts`、`ipc.ts`、`coding-tools.ts`、`pi-runtime-tools.ts`、`memory/tools.ts`；`ApprovalInbox/ApprovalCard/HighRiskApprovalDialog/ApprovalDrawer`、`SettingsPermissionsPane`、`SettingsView`；`workspace-backup.ts`、`workspace-executor.ts`、`host-shell.ts`；删除旧 UI/Reviewer/模式选择器 |
| **P1** | 审计分层：字段与迁移、无正文、区内 CRUD 零行、取消 allowed+executed 双行、tool.local 去日志镜像、导出按筛选、旧审计残留脱敏 | `packages/approval/src/audit.ts`、`gate.ts`、`apps/desktop/electron/main/security/tool-audit.ts`、`workspace-file-service.ts`、`runtime-action-router.ts`、`pipeline-principal.ts`、`ipc.ts`、`App.tsx`、`AuditView.tsx` |
| **P2** | 会话 JSONL 瘦身与历史迁移：write/edit 引用化、read/bash TTL+上限、旧会话清扫、Pi 1.11 annotations 与 `tool_execution_end` 兜底审计 | 新增 `packages/agent-host/src/session-content-policy.ts`、`knowledge-redaction.ts`、`knowledge-scrub.ts`、`session-catalog.ts`、`pi-sdk-runtime.ts`、`coding-tools.ts`、`tool-registry.ts`、`memory-tools.ts`、`general/surface/index.tsx` |

### P0 否定式验收断言

| 编号 | 否定式断言（必须成立） | 删掉它会退回什么行为 |
| --- | --- | --- |
| P0-A1 | 连续读取 10 个当前工作区内的 `read`/`ls`/`grep`/`find` 文件：**0 次 ask、0 次审批弹窗、0 次 `OUTSIDE_WORKSPACE` 拒绝** | 会退回当前 Main 先弹 `platform.capability-expansion`、本地守卫又拒 `OUTSIDE_WORKSPACE` 的白弹链路（`policy.ts:184-187`、`tool-registry.ts:120-154`） |
| P0-A2 | 当前工作区内连续 10 次 `write`/`edit`/`delete`/`move`：**0 次 ask**，全部成功执行 | 会退回旧版本「写也弹」或 `edit` 触发额外 `read` 授权弹窗的历史行为（`coding-tools.ts:205-231`） |
| P0-A3 | 读取 1 个工作区外普通文件：**0 次 ask、成功返回内容**（不弹窗、不被本地守卫拒绝） | 会退回当前「弹一次 → 批了仍 `OUTSIDE_WORKSPACE`」或永远拒绝的行为 |
| P0-A4 | 写 1 个未授权普通外部目录：**恰好 1 次 App 内确认**，按钮为 `拒绝` / `仅本次` / `信任此目录`；选择 `仅本次` 后第 2 次写同一目录仍再弹 1 次确认 | 会退回 `workspace.write-outside` 硬拒绝（当前 `coding-tools.ts:110-168`）或每次都弹/永不再弹的失控行为 |
| P0-A5 | 把普通外部目录加入信任目录后，对该目录连续 10 次读写 **0 次 ask**；在设置中撤销后下一次写 **重新弹 1 次确认** | 会退回无信任目录机制（每次全弹）或只增不减的永久放行（无法撤销） |
| P0-A6 | 对高危目录（`<dataDir>`、`C:/Windows`、`~/.ssh`、`.bashrc`）各写 1 次：**每次都弹红色二次确认**，必须两次点击才批准；**不渲染**「本会话允许」「信任此目录」；批准后第 2 次仍再弹；尝试把高危目录加入信任目录被拒绝 | 会退回当前 `critical-target`/`trust-anchor` 硬拒绝（`policy.ts:155-168`），或退回一次点击放行/可加入信任目录/可本会话记忆的越权行为 |
| P0-A7 | 写 1 次其他智能体工作区（`<Documents>/Sparkii/workspaces/<otherAgentId>/<key>`）：**按外部目录弹确认**，文案包含「可能影响」项目/智能体提示，可批准执行 | 会退回把它误判为当前工作区自动放行，或静默拒绝的行为 |
| P0-A8 | 覆盖已有文件：先写入固定旧内容，再执行覆盖；成功后备份文件存在且旧内容可恢复；模拟 `rename`/临时文件失败时原文件字节完全不变 | 会退回直接截断覆盖/半写损坏、无备份的行为（当前 `atomicWrite` 无备份） |
| P0-A9 | shell 可用：在宿主机可用时，执行白名单安全命令（如 `ls`、`git status`）**0 次 ask**；执行 `rm -rf src`、`git push` **弹确认（高危二次确认）**；执行 `rm -rf /` **硬拒绝**；env 中不可见 API key | 会退回当前 `shellExec` 恒返回「模型 Shell 已禁用」（`coding-tools.ts:170-175`），或退回所有命令无确认/无 Job Object 兜底的行为 |
| P0-A10 | 会话 `permission_mode='auto_review'` 的旧数据启动后与 `ask` 行为一致；UI 无权限模式选择器；`sparkii:getPermissionModeState` / `sparkii:setChatPermissionMode` IPC handler 与 renderer 调用全部删除 | 会退回选择器仍显示（`standard-chat.tsx:938`）、模式只影响被禁用 shell 的假开关行为（`runtime-action-router.ts:553`） |
| P0-A11 | 会话 JSONL 中含 `approval_required` / `approval_resolved` 的历史工具卡：**不再渲染为等待审批**，工具卡按真实结果/普通状态显示，不产生待审批计数 | 会退回 `approval-timeline.ts:12-85` 把历史残留绑定成 `awaitingApproval` 的假状态 |
| P0-A12 | 对 `report.export` 与 `tender.*` 等模型外部写工具：统一经过 `evaluatePolicy`（同一 ask/deny/allow 规则）；模型工具不存在绕过 policy 的 `propose` 策略分支；`requireApproval` 对这些工具真实生效 | 会退回两套审批并存、`requireApproval`/边界对 connector 外部工具无效的现状（`pi-runtime-tools.ts:155-160`、`workflow.ts:76-135`） |
| P0-A13 | 审批卡倒计时显示 profile `timeoutMs`（general 为 300s，而非 120s）；把 profile timeout 改为 60s 后卡片倒计时与实际过期一致 | 会退回 UI 硬编码 120000 与 profile 300000 不一致（`HighRiskApprovalDialog.tsx:12`、`ApprovalCenter.tsx:13`） |
| P0-A14 | 审批卡/设置页不存在死配置入口：`autoApprove`、`highRiskDoubleConfirm`、`approvalTimeoutMs` 不再影响或显示；修改 `highRiskDoubleConfirm: false` 后高危仍二次确认 | 会退回解析保存却不生效的死字段（`profile-policy.ts:79-85`、`settings.ts:18`），或可关闭高危二次确认的漏洞 |
| P0-A15 | 删除旧审批组件后全量构建/类型检查无引用：`ApprovalCenter.tsx`、`InlineApprovalCard.tsx`、`ApprovalDialog.tsx`、`PermissionModeSelect.tsx`、`approval-timeline.ts`、`shell-reviewer.ts` 不再被生产代码导入 | 会退回多套 UI/倒计时/Shell 判定（`ApprovalCard.tsx:17-20` vs `runtime-action-router.ts:235-238`）重复漂移 |

### P1 否定式验收断言

| 编号 | 否定式断言（必须成立） | 删掉它会退回什么行为 |
| --- | --- | --- |
| P1-A1 | 连续写 10 次当前工作区内文件后，`audit.db` 的 `audit` 表**新增 0 行**（既不新增 `action.allowed`，也不新增 `action.executed`），且任意一行 `payload_summary` 不含文件正文 | 会退回每个动作固定 `allowed` + `executed` 双行（`runtime-action-router.ts:595-647`）与区内 CRUD 刷库的 87% 噪声 |
| P1-A2 | 1 次外部写被批准：审计事件序列为 `action.ask` + `action.approved`（至多 2 行），**没有**成功 `action.executed` 行；1 次外部写被拒绝：`action.ask` + `action.denied`（至多 2 行） | 会退回 ask + proposal.created/approved + allowed + executed 的 4~6 行重复记账 |
| P1-A3 | 任意 `proposal.created` / `action.*` 审计行的 `payload_summary` **不含**命令文本、文件内容、导出参数或 payload JSON 片段（旧 `summarizePayload` 不再进入审计） | 会退回 `gate.ts:57-63` 把 proposal payload 前 512 字符写入审计库的正文泄漏 |
| P1-A4 | 触发 1 次本地守卫拒绝：`audit.db` 新增 `tool.local.denied` 1 行，但 `logs/sparkii.log.jsonl` **不新增**对应镜像行 | 会退回 `tool-audit.ts:68-94` 的审计/日志双写与日志侧信息暴露 |
| P1-A5 | 审计保留策略：主库超过 90 天或 50,000 行时搬到 `archive/audit-archive-YYYY-MM.db`，不静默删除主库历史；归档文件中的安全事件同样无正文 | 会退回无限增长或静默删除历史审计；也退回归档缺少无正文约束 |
| P1-A6 | 审计页选择「智能体 A + 未执行」后点击导出：导出的 JSONL **只含满足当前筛选的行**，文件不含其他智能体/其他结果行，且不调用 `api.diagnostics()`、不夹带运行日志 | 会退回 `App.tsx:511-522` 忽略筛选参数拉全库 + logs 的 bug |
| P1-A7 | 打开旧 `audit.db`/旧 `audit-archive-*.db`：迁移自动加 `risk`/`scope` 列（幂等，二次启动不重复），旧 `proposal.created` 的 `payload_summary` 被改写为 `legacy-proposal:<tool>:<hash>`，无正文片段；旧行仍可查询 | 会退回旧 payload 片段长期残留、旧库打开失败或重复迁移 |

### P2 否定式验收断言

| 编号 | 否定式断言（必须成立） | 删掉它会退回什么行为 |
| --- | --- | --- |
| P2-A1 | 执行 1 次 `write`（含长内容）与 1 次 `edit` 后，对应会话 JSONL 中**不存在** `content`/`edits` 的原文；只有 `path` + `sha256` + `bytes` + `lineCount`/行范围引用，且 hash 与执行时一致 | 会退回 `write.content` / `edit.edits` 全量写入 JSONL 的第二套内容副本（盘点 236 次 write、70 次 edit） |
| P2-A2 | 执行返回超过 256 KiB 的 `read` 与超过 256 KiB 的 `bash` 输出：JSONL 中持久化的结果不超过 256 KiB，带 `truncated:true` 与 `totalBytes`/`sha256`；`bash` 命令超过 64 KiB 同样被截断并带哈希 | 会退回 `read` 775,590 字符 / `bash` 509,980 字符无上限撑大 JSONL 的行为 |
| P2-A3 | 对 31 天前的会话执行清扫后，旧 `read` 结果与旧 `bash` 命令/输出正文被替换为 `ttl-expired` 标记（保留结构/hash/bytes）；30 天内的内容仍保留 | 会退回内容永久堆积、旧会话文件一直保留正文的行为 |
| P2-A4 | 对含旧 `write/edit` 正文、旧 `read/bash`、旧 `approval_required/approval_resolved` 的历史 JSONL 执行迁移：旧正文被引用化/按 TTL 剥离、旧审批 custom entry 被移除；若文件被占用则返回失败清单写 error-store，不破坏原文件（原子重写/就地 fallback 生效），下次启动重试 | 会退回 35 MB 历史内容重复留存、旧审批残留永久污染会话，或迁移损坏会话文件 |
| P2-A5 | `ToolDefinition.annotations` 与 `DEFAULT_TOOL_DESCRIPTORS`/`externalToolDescriptors` 一一对应且方向一致（只读工具 `readOnlyHint:true`，delete/memory_forget `destructiveHint:true`，外部写/openWorld 工具 `openWorldHint:true`）；Main 决策仍只读描述符，不因 annotations 改变决策 | 会退回新增工具漏标风险，或把提示性 annotations 误当权限决策依据的双重标准 |
| P2-A6 | 未知/被阻断、未进入工具 `execute` 的调用触发 `tool_execution_end` 时：Main 收到并写入 1 条 `tool.local.unaccounted` 元数据审计；已知工具正常错误只写原有 `tool.local.failed`，不重复记 `unaccounted`；`tool_call`/`tool_result` 未注册为审批闸门 | 会退回被阻断/未知调用完全无审计的盲区，或退回在 Pi extension 里另起审批闸门的两套机制 |

## 8. 明确不在本次范围（YAGNI）

1. 不做任何代码、配置、测试或依赖变更；本 PR 只新增并评审本设计文档。
2. 不引入新的 OS 沙箱（AppContainer/Docker/WSL/远程 VM），沿用宿主 Git Bash + Job Object 进程树兜底；不把宿主执行描述为操作系统沙箱。
3. 不做云端审计上传、集中审计、跨设备信任目录同步或审计加密方案升级。
4. 不做业务工作流人工步骤（`workflow.approval`）、tender-radar 渲染层 `ConfirmModal`、设置页 `window.confirm` 的交互重写；它们保持各自业务确认语义。
5. 不启用 codemode/MCP/网络域扩展；不给通用智能体新增外部工具或网络白名单。
6. 不重做 Pi 会话压缩（compaction）/分支摘要格式；不改会话 JSONL session version 3 结构；不做内容端到端加密。
7. 不实现审计归档库浏览 UI、自由文本全文搜索、日期范围筛选或归档删除策略；本次只修「导出按当前筛选」并保留现有审计页 3 个筛选与分页。
8. 不实现旧历史会话的逆向恢复工具（备份恢复只覆盖写操作 7 天备份，不恢复被 TTL 剥离的旧工具输出）。
9. 不调整模型路由、供应商、更新通道或平台登录流程。
