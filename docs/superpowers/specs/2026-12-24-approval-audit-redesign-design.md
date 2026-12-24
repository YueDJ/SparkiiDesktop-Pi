# 审批与审计体系重构设计

日期：2026-12-24（第 3 版，按 R2 只读架构复核修订）
状态：待 owner 确认（**P0/P0b 分期待 owner 确认**；owner 定稿第 2 条的 connector/外部工具统一覆盖依赖 P0b 完成，P0 单独交付不声称满足该条全部范围）
实施范围：本文件只定义正式设计契约；代码改动在后续实施计划中按 P0/P0b/P1/P2 分阶段落地。
依据输入：
- owner 定稿口径：`2026-12-24-approval-audit-final-decisions.md`（第 3 轮）
- 只读现状盘点报告：`inventory-report.md`（下文物证均引用其 file:line，并已对照仓库当前代码复核）
- 讨论稿 v1：`2026-12-24-approval-audit-design.md`
- 架构师只读评审报告（A + B）：`arch-review-approval.md`

口径说明：**工作区外普通文件读继续按 2026-12-01 口径 allow（只读、不弹窗）**；owner 第 3 轮定稿只明确外部写、信任目录读写与高危目录，本设计沿用 12-01 外部读放行口径。

## 1. 背景与现状诊断

当前桌面的「审批」实际上是两套互不相通的机制，审计则是三份不同用途的数据混在一起。

### 1.1 审批现状：两套机制并存，且存在「白弹」和死路径

| 现象 | 代码物证 | 直接影响 |
| --- | --- | --- |
| 工作区 CRUD 已直通，不再弹窗 | `packages/approval/src/security/policy.ts:189-206`（`workspace.read` / `workspace.crud` allow）；`apps/desktop/electron/main/security/action-normalizer.ts:105-169`（工具描述符）；`apps/desktop/test/coding-tools.test.ts:90-111` | 真正会弹审批的并不是区内读写；`edit` 仍额外发一次区内 `read` 授权请求（`coding-tools.ts:205-208`） |
| 工作区外读会「先弹窗、批准后仍被拒」 | `packages/approval/src/security/policy.ts:71-87,184-187`（只有 `workspaceBoundary: strict` 才 allow）；`apps/desktop/agents/general/security/approval.yaml:1-5`（general 未声明 strict）；`packages/agent-host/src/tool-registry.ts:120-154` 与 `packages/agent-host/src/workspace-guard.ts:243-338`（本地 `OUTSIDE_WORKSPACE` 再拒绝） | 用户批了也读不到，属于白弹 |
| 第二套审批绕开策略 | `packages/agent-host/src/pi-runtime-tools.ts:155-160`（连接器写一律 `propose`）；`apps/desktop/electron/main/workflow.ts:76-135`（broker 直接进 `ApprovalGate`）；`packages/approval/src/gate.ts:52-89` | `requireApproval`、`workspaceBoundary` 对 `report.export`、`tender.*` 等不生效；`bid-writing` 的 `workspaceBoundary: strict` 对 `report.export` 也不生效（`apps/desktop/electron/main/ipc.ts:4820-4931`） |
| 权限模式选择器仍在，但只影响 shell，而通用智能体 shell 被本地禁用 | `apps/desktop/src/trust/PermissionModeSelect.tsx:16-25,126-176`；`apps/desktop/src/surface/standard-chat.tsx:938`；`apps/desktop/electron/main/security/runtime-action-router.ts:553`；`packages/agent-host/src/coding-tools.ts:170-175,192-196`（`shellExec` 桩恒返回「模型 Shell 已禁用」） | 用户看到「每次询问 / 自动审查」但多数路径无实际作用 |
| 死配置与失配 | `autoApprove`、`highRiskDoubleConfirm` 在 `apps/desktop/electron/main/security/profile-policy.ts:74-85` 被解析却在 `evaluatePolicy` 从未读取；`AppSettings.approvalTimeoutMs` 在 `apps/desktop/electron/main/settings.ts:18` 全仓无引用；UI 倒计时硬编码 120s（`apps/desktop/src/trust/HighRiskApprovalDialog.tsx:12`、`ApprovalCenter.tsx:13`、`apps/desktop/src/platform/HomeView.tsx:53`），profile 实际 `timeoutMs: 300000`（`apps/desktop/agents/general/security/approval.yaml:2`） | 配置看似可调，实际不生效；倒计时与真实过期时间不一致 |
| 旧审批残留仍在渲染 | 本机会话 JSONL 有 `approval_required` 379 条 / `approval_resolved` 377 条；`apps/desktop/agents/general/surface/approval-timeline.ts:12-85` 仍在读取并给工具卡挂 `awaitingApproval`；`apps/desktop/agents/general/surface/index.tsx:19-21,57-70` 仍调用 | 历史审批显示成「等待审批」的假状态；当前 `packages/agent-host/src/session-catalog.ts:127-135` 只过滤 session 头，`apps/desktop/src/surface/normalize.ts:24-87` 并不过滤旧审批，需 P0 新增过滤 |
| 旧审批 UI 重复/死代码 | `apps/desktop/src/trust/ApprovalCenter.tsx`（与抽屉重复列待办）、`apps/desktop/src/approval/ApprovalDialog.tsx`（仅测试引用）、`InlineApprovalCard.tsx`（与 `ApprovalCard` 重复包装）、`ApprovalCard.tsx:17-20` 与 `runtime-action-router.ts:235-238` 两处 shell 可记忆判定 | 多处文案/倒计时/风险徽标各自一套 |

### 1.2 审计与内容存储现状

| 现象 | 代码物证 | 真实数据量（盘点） |
| --- | --- | --- |
| 每个动作固定写 `action.allowed` + `action.executed` 两行 | `apps/desktop/electron/main/security/runtime-action-router.ts:595-647`；`edit` 额外先请求一次 `read` 授权（`packages/agent-host/src/coding-tools.ts:205-231`） | 本机 `audit.db` 约 36 MB / 18,596 行；`workspace-file.read` 9,505 行占绝大多数（聚合 `event_count` 84,394 次） |
| 审计写入含 ≤512 字符 payload 片段 | `packages/approval/src/gate.ts:63`（`summarizePayload`）；`packages/approval/src/proposal.ts:44-47`；`packages/approval/src/audit.ts` append 截断到 512（约 `:527-530`） | 对旧 `bash/write/edit` proposal 可能留下命令/内容开头片段 |
| `tool.local.*` 同时写审计库和结构化日志 | `apps/desktop/electron/main/security/tool-audit.ts:70-86` 写审计，`:88-106` 写 `logger.log` | 双写；日志中也有本地拒绝/失败信息 |
| 内容真正重复在 Pi 会话 JSONL | `packages/agent-host/src/pi-sdk-runtime.ts:282,496`（`<dataDir>/pi-agent/sessions`）；`packages/agent-host/src/knowledge-redaction.ts:9-11,62-175,253-303`（只剥离 knowledge/document 图片，其余全量落盘） | 185 个 JSONL 约 35 MB：`write.content` 236 次、`edit.edits` 70 次、`read` 结果 775,590 字符、`bash` 输出 509,980 字符 |
| 审计导出忽略筛选并附带日志 | `apps/desktop/src/audit/AuditView.tsx:147-164` 传了筛选后的 JSONL，但 `apps/desktop/src/App.tsx:511-522` 忽略参数，改调 `api.diagnostics()` 拉全量 audit + logs | 导出始终是全库，不是当前筛选 |
| 审计 UI 只有 3 个筛选，无资源/会话/任务/日期维度 | `apps/desktop/src/audit/AuditView.tsx:40-333`；`apps/desktop/src/audit/audit-query.ts:81-82` | 存储层已支持多维下推（`apps/desktop/electron/main/ipc.ts:4970-5007`、`packages/approval/src/audit.ts:117-145`），UI 没暴露 |

### 1.3 诊断结论

1. 权限问题不是「弹窗太多」，而是**边界和弹窗对象错了**：区内直通已成立，真正需要治理的是越界写、高危目标、外部工具与 shell；同时要消灭「批了也读不了」的白弹。
2. 审批必须收口为**一个决策引擎**；`ApprovalGate` 只保留「待决状态 + 审批 UI 传输」职责，不再做第二套策略判断、不再为工具动作写 `proposal.*`。
3. 审计必须分为**安全审计（决策元数据）**与**会话内容（Pi JSONL，唯一内容载体）**；审计库不再承担内容备份。

## 2. owner 定稿的信任边界

### 2.1 信任域与非信任域

| 目标 | 读（read/ls/grep/find） | 写/改/删/移动（write/edit/delete/move） | 说明 |
| --- | --- | --- | --- |
| 当前会话工作区（canonical `workspaceRoot`） | 免审 allow | 免审 allow | 默认信任域；`plan` 模式仍只读。`delete`/`move` 同样免审，但受原子写与对象身份护栏约束；**凭据/配置文件（`.env`、`.git/config`、`id_rsa` 等）仍按 §2.2 高危优先** |
| 当前会话的 `input/` 只读输入与 `scratch` | 免审 allow | `scratch` 内部允许；`input` 只读 | 沿用 TaskGrant 的 `inputRoots`/`scratchRoot`；**凭据/配置文件不豁免（见 §2.2/§2.3）** |
| 已加入的信任目录 | 免审 allow | 免审 allow | 设置或审批卡显式添加，可撤销；高危目录永远不能成为信任目录 |
| 未授权外部目录读 | 免审 allow（只读，沿用 2026-12-01 口径） | — | 不再弹窗，也不再被本地守卫以 `OUTSIDE_WORKSPACE` 拒绝 |
| 未授权外部目录写 | — | 弹一次 App 内确认：`拒绝` / `仅本次` / `信任此目录` | **不硬拒绝**；批准后执行并写安全审计 |
| 其他智能体工作区 / 其他项目目录 | 按外部读 allow | 按外部目录写确认处理 | 额外提示「可能影响项目 <项目名> / 其他智能体 <agentId>」；用户可允许 |
| 高危目录 / 高危凭据目标 | 高危二次确认（每次必问） | 高危二次确认（每次必问） | **不硬拒绝**；不能加入信任目录、不能「本会话允许」、红色警示、必须二次点击确认 |
| 平台保留目录 `.sparkii`、工作区根本身/父目录、盘符根、符号链接/junction/硬链接别名、灾难命令 | 硬拒绝 | 硬拒绝 | 这些不是「高危确认」可放行的对象 |

### 2.2 高危目录清单（高优先级判定，覆盖信任目录/外部目录判断）

判定顺序：**硬拒绝 → 高危凭据/配置文件模式（对 workspace/input/scratch/trusted/external 一律生效，段名匹配如 `.env`/`.env.*`/`.git/config`/`.git/hooks/**`/`.bashrc`/`.npmrc`/`.gitconfig`/`id_rsa`/`.codex/**`/`.cursor/**`/`.claude/**` 等）→ TaskGrant 本体资源（其中仅 `<dataDir>/tasks/<taskId>/scratch` 的 app-data 根高危对当前 TaskGrant `scratchRoot` 豁免；凭据文件名不豁免）→ 其他高危根（`<dataDir>`/系统目录/启动项/凭据目录等）→ 信任目录/外部/记忆授权 → 普通 ask**。高危判定对读与写都生效，且每次动作重新按 canonical 路径计算，不缓存。

1. **应用自身数据与程序文件**
   - `<dataDir>`（默认 `%LOCALAPPDATA%\SparkiiDesktop\data`，`apps/desktop/electron/main/paths.ts:11-16`）：包含 `settings.json`、`keyring`、`sessions.db`、`audit.db`、`pi-agent/sessions`、平台票、更新目录等；例外：`runtime.ts:430` 的 `scratchParent` 位于 `<dataDir>/tasks` 下，其中与当前 TaskGrant 绑定且经 canonical/identity/reparse 复核的 `scratchRoot` 按 §2.1 内部 allow（优先级见下），`<dataDir>` 其余路径（如 `settings.json`）仍为高危；
   - `%LOCALAPPDATA%\SparkiiDesktop` 下除 `<dataDir>` 以外的应用目录、`%APPDATA%\SparkiiDesktop`；
   - 安装目录：`dirname(process.execPath)`、`process.resourcesPath`。
2. **系统目录**：`C:/Windows`、`C:/Program Files`、`C:/Program Files (x86)`、`C:/ProgramData` 及其后代（读取如系统 DLL 同样按高危确认，不静默放行）。
3. **启动项**：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup`、`%ProgramData%\Microsoft\Windows\Start Menu\Programs\StartUp`，以及 shell 命令中出现 `reg add ...\\CurrentVersion\\Run`、`schtasks /create`、`sc create` 等启动项写入模式。
4. **shell 配置**：`.bashrc`、`.bash_profile`、`.bash_login`、`.profile`、`.zshrc`、`.zprofile`、`.zshenv`、`.config/fish/**`、PowerShell profile 文件（`Microsoft.PowerShell_profile.ps1` 等）、`.gitconfig`、`.npmrc`。
5. **凭据目录与信任锚文件**（沿用 `packages/approval/src/security/trust-anchor.ts:1-23,48-63` 的名单并扩展目录）：`~/.ssh/**`、`~/.aws/**`、`~/.gnupg/**`、`~/.config/gcloud/**`；`.env` / `.env.*`、`.git-credentials`、`.netrc`、`.pypirc`、`.mcp.json` / `mcp.json`、`id_rsa` / `id_ed25519`、`.git/hooks/**`、`.git/config`、`.codex/**`、`.cursor/**`、`.claude/**`；以及 shell 命令中出现 `cmdkey`、`vaultcmd`、读取凭据管理器/SSH 私钥的模式。
6. **高危 shell 命令**（`apps/desktop/electron/main/security/action-normalizer.ts:54-103`）：现有 `HIGH_RISK_PROCESS`（`rm -rf`、`git reset --hard`、`drop table/database`、`mkfs`、`format` 等）与 `git push` 等远端写；都走高危二次确认。真正灾难性的模式（`mkfs`、`format X:`、`dd of=/dev/*`、对根/家目录/盘符的 `rm -rf`）仍由 `CATASTROPHIC_TARGET_RULE` 硬拒绝。

### 2.3 硬拒绝与高危判定拆分

当前代码把「永远不能做」与「必须每次二次确认」混在 `scope:'critical'` 与 `trustAnchor:true` 两个布尔里（`windows-platform.ts:277-310`、`action-normalizer.ts:256-311`、`policy.ts:148-165`），必须拆成两套判定：

1. **数据源拆分**
   - `packages/approval/src/security/types.ts` 的 `ProtectedRoot` 增加 `riskClass: 'deny' | 'high-risk'`；`apps/desktop/electron/main/security/windows-platform.ts:277-310` 的 `windowsProtectedRoots()` 为每项显式标注：
     - `deny`：盘符根/卷根（`opts.volumes`）、用户主目录根本身（`opts.home`，仅根本身，不含子目录）；这些仍用于 `admitWorkspace` 的 `boundary` 拒绝（`workspace-admission.ts`）；
     - `high-risk`：`opts.windowsDir`、`opts.programFiles`、`opts.programFilesX86`、`opts.programData`、`opts.appData`、`opts.localAppData`、`opts.dataDir`、安装目录（`dirname(process.execPath)`、`process.resourcesPath`）、凭据目录（`.ssh`/`.aws`/`.gnupg`/`.config`/`.git-credentials`/`.gitconfig` 等）以及 `%APPDATA%/SparkiiDesktop` 应用目录；
   - **ProtectedRoot `policy` 与 `riskClass` 并存/派生**：保留 `ProtectedRoot.policy` 字段并由 `riskClass` 派生：`riskClass:'deny'` 的盘符根/用户主目录根保持 `policy:'boundary'`，`riskClass:'high-risk'` 的系统/应用/凭据/安装目录设为 `policy:'closure'`；`workspace-admission.ts:48,71-84` 与 `task-grant-factory.ts:60-77` 的 admission 继续按 `policy` 拒绝 workspace/inputRoots 落入任意 closure 或 boundary 根（新增 high-risk 根同样拒绝准入），不因 riskClass 新增而漏放；
   - `.sparkii`、workspaceRoot 本身及其父目录、reparse/symlink/junction、硬链接别名（`linkCount > 1`）、`CATASTROPHIC_TARGET_RULE` 仍为硬拒绝，不进入高危表；
   - `workspace-admission.ts` 继续拒绝把 workspace 放在任何 protected root（`deny` 或 `high-risk`）中，避免工作区落入应用数据/凭据目录；
   - **平台内部优先级（最终口径）**：`hardDeny → 高危凭据/配置文件模式（对 workspace/input/scratch/trusted/external 一律生效）→ TaskGrant 本体资源（workspaceRoot / inputRoots / scratchRoot，经 canonical/identity/reparse 复核；仅 `<dataDir>/tasks/<taskId>/scratch` 的 app-data 根高危对当前 TaskGrant scratchRoot 豁免，凭据文件名不豁免）→ 其他高危根（dataDir/system/startup/凭据目录等）→ trusted/external/记忆授权`。`classifyPath` 必须先做段名级的凭据/配置文件检查（`.env`/`.env.*`/`.git/config`/`.git/hooks/**`/`.bashrc`/`.npmrc`/`.gitconfig`/`id_rsa`/`.codex/**`/`.cursor/**`/`.claude/**` 等，命中即 `highRiskReason:'credentials'` 或 `'shell-config'`，即使目标在 workspace/input/scratch/trusted 内也立即生效）；再识别当前 TaskGrant 的 `workspaceRoot`/`inputRoots`/`scratchRoot` 并标记 `scope`（scratchRoot 豁免 dataDir 根高危、不豁免凭据/配置模式）；最后再对非本体资源判断 `<dataDir>`/系统/启动项/凭据目录等高危根。例：工作区或 scratch 内 `.env`、`.git/config`、`id_rsa` 都是 `highRiskReason` 高危；`<dataDir>/tasks/<taskId>/scratch/a.txt` 是 `scope:'scratch'` allow，`<dataDir>/settings.json` 是 `highRiskReason:'app-data'` 高危。
2. **`ResourceRef` 字段拆分**
   - 新增 `hardDenyReason?: 'root' | 'reserved' | 'alias' | 'reparse' | 'catastrophic'` 与 `highRiskReason?: 'app-data' | 'system' | 'startup' | 'shell-config' | 'credentials'`；
   - `trustAnchor` 只保留给「硬链接/身份别名」等硬拒绝语义；凭据文件名/配置目录/`.env` 等改由新增 `packages/approval/src/security/high-risk.ts` 的 `classifyHighRiskTarget()` 归入 `highRiskReason`；
   - `action-normalizer.ts` 的 `classifyPath`（`action-normalizer.ts:256-311`）：先按上述最终优先级检查硬拒绝/段名凭据配置模式 → TaskGrant 本体资源（标记 scope，但已命中的凭据配置 `highRiskReason` 保留且优先）→ 其他高危根；命中 `hardDenyReason`/alias/reparse/`.sparkii` 时标 `hardDenyReason`（`scope:'critical'` 仅保留给硬拒绝根）；命中凭据/配置文件或高危根均标 `highRiskReason: <category>`（凭据配置文件不因 scope 为 workspace/input/scratch/trusted 而洗掉）；信任目录命中标 `scope:'trusted'` 但必须先经过前述凭据配置与高危根检查。
3. **策略与执行器同步**
   - `policy.ts:148-165` 决策顺序改为：① 对 `scope === 'critical'`、`hardDenyReason`、`trustAnchor(alias)` 返回 deny；② 见到 `highRiskReason` 即返回 `ask` + `risk: 'high-risk'`（`ruleId: 'platform.high-risk-confirm'`，跳过一切工作区/scratch/信任目录/会话记忆豁免）；③ 再做 workspace/input/scratch/trusted 的 allow/只读判断；
   - `workspace-executor.ts:171-174` 不再以 `trustAnchor` 一刀切拒绝：硬拒绝原因仍拒绝；`highRiskReason` 目标只有在 `action` 已通过高危审批（带 `approved` 标记且执行前身份/父链/reparse/hardlink 复核通过）后才允许写入/删除/移动；
   - `apps/desktop/electron/main/security/document-access.ts:12-40` 同样按硬拒绝/高危拆分：硬拒绝仍拒绝；不再把凭据/配置文件名当硬拒绝；**P0 过渡行为**：`document.read` 仍走 `handleConnectorRead` + `authorizeDocumentReadPaths`，保持现有 `workspace/input/scratch` 允许范围与拒绝行为（**P0 期对高危/信任目录仍拒绝、不崩溃、不误放行**），P0b 接入统一引擎后再按已批准高危标记放行并做批准后身份/reparse/hardlink 复核；
   - `packages/approval/src/security/capability-gateway.ts:55-60` 的 lease 检查只拒绝硬拒绝目标（`critical/hardDenyReason/alias`），允许已批准的高危外部动作进入 lease；执行前仍做 target/fingerprint 复核。
4. **本地守卫收口（P0 必改）**
   - `packages/agent-host/src/workspace-guard.ts`、`workspace-tools.ts`、`tool-registry.ts`、`coding-tools.ts`、`packages/agent-host/src/workspace-search-tools.ts`（`ls/grep/find` 定义处 `:277+`）：本地守卫只做**身份/reparse/保留目录/内容约束**（`.sparkii`、reparse、硬链接别名、非目录/非法路径、空路径、内容大小等），**不再按 workspace 根做最终裁决**；`ls/grep/find` 的路径解析/搜索根同样服从「Main allow 返回 canonicalPath」语义，外部目录/信任目录搜索不再被 workspace 根裁剪（`.sparkii` 排除与 canonical 身份复核保留）；
   - 读路径：`tool-registry.ts:120-154` 先发 Main `requestAction`；Main 返回 allow 时带 `canonicalPath`（外部读也返回），本地只校验目标 canonical 身份未变、不是 reparse/hardlink/`.sparkii`，不再调用 `resolveWorkspacePath(root, authorizedPath)` 拒绝外部路径；
   - 写/删/移路径：`coding-tools.ts:110-168` 的 `withWorkspacePathResolution` 与 `workspace-tools.ts:53-76` 的 `targetPath` 不再因 `OUTSIDE_WORKSPACE` 本地拒绝；先做身份/保留目录/preflight，再把原始参数/绝对路径发 Main，Main 返回批准后的 `canonicalPath` 作为唯一授权目标，执行器只对该 canonicalPath 操作；本地 preflight 若发现 reparse/hardlink/`.sparkii` 仍直接拒绝；
   - `edit` 的额外授权请求：删除 `coding-tools.ts:205-208` 的额外 `requestToolAction('read')`，源文件预读只做本地内容约束检查，由 Main 的 `edit` action 统一授权并在执行前复核目标身份；
   - `skillDir` 现有本地读例外保留（`tool-registry.ts:100-120`）。

### 2.4 写操作原子落盘、预览与备份

- 所有结构化写（`write`/`edit`）在 Main `apps/desktop/electron/main/security/workspace-executor.ts:297-338` 的 `atomicWrite` 中执行：同目录临时文件 `.<basename>.sparkii-<uuid>.tmp` → `writeFile` → `fsync` → `rename` 替换；失败清理临时文件，原文件不变。
- 覆盖已有文件前生成备份（新增 `apps/desktop/electron/main/security/workspace-backup.ts`，由 `workspace-executor.ts` 与 `connector-action-executor.ts` 共用，在 `rename` 前调用）：
  - 备份路径：`<dataDir>/workspace-backups/<sessionId>/<actionId>/<sha256(canonicalPath) 前 16 位>-<basename>`；
  - 备份失败则中止写入（返回 `BACKUP_FAILED` / `IO_FAILED`），不触碰目标文件；
  - 备份保留 **7 天**，Main 启动后 8 秒空闲清扫过期备份（在 `apps/desktop/electron/main/index.ts` 启动流程注册）。
- 共享原子写：从 `workspace-executor.ts:297-338` 抽出 `apps/desktop/electron/main/security/atomic-file.ts`（临时文件 `.<basename>.sparkii-<uuid>.tmp` → `writeFile` → `fsync` → `rename`，失败清理临时文件、原文件不变），`workspace-executor.ts` 与 `connector-action-executor.ts` 共用，任何覆盖写不得绕过。
- 覆盖已有文件的审批/确认卡展示旧文件摘要与预览（大小、sha256、文本前 20 行或编辑 diff 摘要）；区内直写不弹卡，但 tool result 返回 `details.backupPath`，会话 JSONL 工具结果只记录元数据；外部未授权目录/高危覆盖写的审批卡按 §3.5 展示旧文件预览；`report.export` 覆盖已有文件由 `connector-action-executor` 按 §3.1 展示确认卡（高危时含在 `HighRiskApprovalDialog` 内），不能豁免预览/备份。
- 删除/移动沿用 `workspace-executor.ts:400-460` 的 reparse/hardlink/身份校验；对目录删除继续做树围栏（`collectTree` 位于 `workspace-executor.ts:345-360`，内部调用 `workspace-tree-fence.ts`）。
- **`workspace-executor.ts` scope-aware 改造（P0）**：
  - 允许写/删/移的 `ResourceScope`：`workspace`、`scratch`、`trusted`、`external`、`high-risk`；`input` 只读；`critical`/`hardDeny` 拒绝（`verifyResource` 不再一刀切拒绝 `external`）。
  - 根与边界按 scope 决定：`workspace` 绑定 `grant.workspaceRoot`；`scratch` 绑定 `grant.scratchRoot`；`trusted` 校验目标落在当前 `approvalTrustedDirs` canonical 目录内（实时重查 settings）；`external` 以规范化目标及父链的 canonical/identity/parentIdentity/reparse/hardlink 为边界，**不要求落回 workspaceRoot**；`high-risk` 仅在带 Main 注入的 `ExecutionAuthorization{approvedHighRisk:true}` 且执行前身份/父链/reparse/hardlink 复核通过后放行。
  - `ensureRoot`/`ensureDirectoryChain` 只对 `workspace`/`scratch` 创建任务根；对 `trusted`/`external`/`high-risk` **不得创建任意根**：仅校验并沿用已存在的授权父目录链，缺失目录只能在已通过 canonical/identity 复核的父链下逐段创建并锁边界，否则 fail closed（`SCOPE_DENIED`/`IO_FAILED`）。
  - **Main-only `ExecutionAuthorization`**：类型定义在 `packages/approval/src/security/types.ts`（不进入 `RuntimeActionRequest` 信封、不进入 action payload，Runtime 不可设置）；`RuntimeActionRouter` 在批准/复核后构造不可伪造的 `ExecutionAuthorization`（`{ approvedHighRisk: boolean; actionId: string; approvedPayloadHash: string }`），作为独立执行参数传给 `workspace-executor.execute(action, grant, auth)` / `connector-action-executor`；它不由 `RuntimeActionRequest`/action payload 携带，Runtime 无法设置；执行器必须校验 `auth.actionId === action.id`、`auth.approvedPayloadHash === action.payloadHash`，对 `highRiskReason` 目标缺 `approvedHighRisk:true` 时返回 `HIGH_RISK_UNAPPROVED`。`connector-action-executor` 复用同一 `ExecutionAuthorization`/high-risk 复核。
- `report.export` 的保存路径不经过 `workspace-executor`，其覆盖/高危/备份/原子写/预览统一在 `connector-action-executor` 中按 §3.1 流程处理（P0b）；保存对话框“另存为”不豁免备份与原子写。

## 3. 目标架构

### 3.1 单一决策引擎（Main 唯一权威）与动作契约

最终唯一主链：

```text
Pi tool → RuntimeActionRequest（统一信封）→ RuntimeActionRouter（唯一决策/执行编排）
→ ActionNormalizer（Main 可信描述符）→ evaluatePolicy（唯一 allow/ask/deny）
→ [ask: ApprovalGate 仅作待决状态 + UI 传输] → 执行器
   （workspace-executor / host-shell / connector-action-executor）
→ 统一 action.* 安全审计
```

本 spec 的 P0 落地本地路径/shell/高危/UI/信任目录/审批记忆与**动作契约**；`connector/外部/专用智能体工具` 的整体接入为 P0b 独立立项（§3.7），本 spec 先固化其接口合同，避免 P0 实施面过大。

关键实现落点：

- `packages/approval/src/security/types.ts`：`CapabilityKind` 增加 `memory.write`（P0b 接入 memory_forget）；`ResourceKind` 增加 `'memory'`、`'connector-target'`；`ResourceScope` 增加 `'trusted'`、`'high-risk'`、`'plugin'`（外部业务工具/本地 agent-data）；`ResourceRef` 增加 `hardDenyReason`、`highRiskReason`；`PolicyOutcome` 增加 `risk?: SecurityRisk` 与 `memoryEligible?: 'session-shell' | 'session-tool' | null`；`ProtectedRoot` 增加 `riskClass`。
- `ActionNormalizer`（`action-normalizer.ts`）描述符契约扩展：
  - `pathArgs?: string[]`：仅路径工具；`resourceArgs?: string[]`：外部工具目标参数（如 `targetTenderId` → `ResourceRef{kind:'connector-target', value:'connector-target:<id>', scope:'external'}`）；
  - `deferredTarget?: 'save-dialog'`：`report.export` 专用；`report.export` descriptor 去掉 `pathArgs`（当前 `action-normalizer.ts:180-190`），归一化阶段接受无 `path` 的 payload（`ActionNormalizer.normalize` 不再对 report.export 抛 `missing path argument`），资源固定记 `{kind:'connector', value:'report.export', scope:'external'}`；
  - 外部工具描述符继续由 `externalToolDescriptors`（`action-normalizer.ts:194-227`）生成：非 read 工具 `approvalClass: 'human_required'`（平台默认 ask），read 工具 `auto`（平台默认 allow）；
  - `memory_forget` 描述符（P0b）：capability `memory.write`、resource `{kind:'memory', value:'memory', scope:'external'}`、`approvalClass: 'human_required'`、risk `high-risk`；`memory_remember/memory_search` 平台可信 allow；
  - `DEFAULT_TOOL_DESCRIPTORS` 之外，显式拒绝未在 profile `tools` 中声明的工具（统一校验，不仅限 `handleConnectorRead` 的 `ipc.ts:2318`）。
- `RuntimeActionRouter` 决策顺序（固定）：

```text
1. TaskGrant / lifecycle / owner / runtime origin / 工具是否在当前 profile 声明 校验（失败 → deny）
2. ActionNormalizer 从 Main 可信描述符重建 action（身份、资源、payload hash、risk）
3. 硬拒绝：plan 模式、platform not ready、hardDenyReason（盘符根/工作区根及父目录/.sparkii/
   reparse/硬链接别名）、灾难命令（deny；附带 action.denied 审计）
4. 高危（一）：高危凭据/配置文件段名模式（.env/.env.*/.git/config/.git/hooks/**/.bashrc/.npmrc/
   .gitconfig/id_rsa/.codex/**/.cursor/**/.claude/** 等，对 workspace/input/scratch/trusted/external
   一律生效）→ ask(strong)；以及非路径 action.risk === 'high-risk'（高危 shell 命令、memory_forget、
   外部工具 high-risk 如 tender.generate_analysis）→ ask(strong)/高危模态，跳过一切记忆与信任
5. TaskGrant 本体资源：目标经 canonical/identity/reparse 复核落在 workspaceRoot / inputRoots /
   scratchRoot → workspace（CRUD allow）/ input（只读 allow）/ scratch（CRUD allow）按 §2.1；
   仅 <dataDir>/tasks/<taskId>/scratch 的 app-data 根高危对当前 TaskGrant scratchRoot 豁免，
   凭据/配置文件模式不豁免（已在第 4 步截住）；trusted 目录不在 TaskGrant 本体资源内，留在第 7 步
6. 高危（二）：其他高危根（<dataDir>/系统目录/启动项/凭据目录等）→ 视为 action.risk === 'high-risk'
   → ask(strong)/高危模态，跳过一切记忆与信任
7. 平台基础规则：
   - trusted 目录 CRUD 与只读搜索 → allow；
   - external 只读 → allow；安全 shell 命令 → allow；
   - 平台可信 memory 读/写、knowledge.fetch_document 内部 rag-cache 写入 → allow；
   - 外部/业务写（human_required）、非安全 shell → ask（默认 ask）
8. profile 收紧项 requireApproval：仅当第 7 步结果为 allow 且 action 命中 requireApproval
   （capability 或 toolName）时升级为 ask（ruleId: 'profile.require-approval'，
   memoryEligible: null，每次都要确认）；不会覆盖 deny，也不作用于第 7 步已是 ask 的动作
9. 审批记忆：仅对非高危、非 requireApproval 的 ask（普通 shell/外部工具写）按会话记忆 allow
10. 其余 → deny
11. 执行前重新校验 target identity / parent / payloadHash（connector 再校验 target/主体/privacy）；
    通过后由 Main 注入不可伪造的 ExecutionAuthorization{approvedHighRisk, actionId,
    approvedPayloadHash} 并执行；失败写 action.failed
```

- **`requireApproval` 语义（采用方案甲）**：定义为「在平台默认 allow 之上追加 ask」的 Profile 收紧项；顺序固定为**基础规则（含 `human_required` 直接 ask）先执行，`requireApproval` 只叠加在基础 allow 之上**；`evaluatePolicy` 在第 7 步得到 allow 后检查 `requireApproval`。当前 `tender-radar` 的 8 个条目与 `contract-review`/`procurement-review` 的 `report.export` 都是与 `human_required` 重复的死项，P0b 将这三个 profile 的 `requireApproval` 清空为 `[]`；其余 profile 也保持 `[]`。可红测试使用一个默认 allow 的条目（如临时 profile `requireApproval: ['read']`）：删除该项后区内 `read` 从 ask 变 allow。`externalToolDescriptors` 的非 read 默认 `human_required` 直接在第 7 步给出 ask，不再依赖 `requireApproval` 重复表达。
- **工具动作审计归属**：工具动作的 ask/approve/deny 只由引擎写 `action.*`；`ApprovalGate` 不再为工具动作写 `proposal.*`（`executionMode: 'caller'` 的本地/外部工具请求跳过 Gate 审计）；仅业务 workflow 人工步骤与渲染层 `requestExportReport`（业务确认）在 P0/P0b 过渡期保留 `proposal.created/approved/denied/expired/cancelled` 元数据；完整事件保留/退役矩阵见 §4.1。P0 先把 `gate.ts:63` 的 `proposal.created` `payloadSummary` 从 `summarizePayload(p.payload)` 改为 `toolName/target` 元数据，避免 P0→P1 窗口继续写正文摘要（含 `requestExportReport`）。
- **`connector-action-executor`（新增，`apps/desktop/electron/main/security/connector-action-executor.ts`）**：
  - 承接现 `ipc.ts:4800-4950` 批准后的执行段：`CapabilityGateway.issue` → 目标绑定 → 目标/主体/privacy 复核（复用 `guardApprovedExternalTarget`，`ipc.ts:4753-4778`）→ `rt.executor.execute` / `externalServices.invokeTool`；失败按 `auditMode` 写 `action.failed`（engine）或 `connector.export.failed`/`proposal.failed`（business），成功按 `auditMode` 写 `action.approved`（已由引擎记录）或无 `action.*` 的 `proposal.executed`/provenance；
  - **审计归属参数**：`executeApprovedExport` 显式接收 `auditMode: 'engine-action' | 'business-proposal'`（由调用方固定传入，不可由 payload/请求参数设置）：`engine-action` 用于模型工具路径，引擎写 `action.ask/approved/denied/failed`；`business-proposal` 用于渲染层 `requestExportReport` 业务确认路径，**绝不写任何 `action.*`**，取消/拒绝/超时写 `proposal.denied`/`proposal.expired` + `execution.blocked`，执行失败写 `proposal.failed` + `connector.export.failed` provenance，成功写 `proposal.executed` + `connector.*` provenance。
  - 对 `report.export` 的**批准后目标绑定**流程（步骤中的审计事件均按上述 `auditMode` 分派）：
    1. 引擎先批准无 path 的 `report.export` action（资源只有 connector 工具/会话）；
    2. executor 在发 lease/落盘前弹保存对话框；用户取消 → 返回不执行（`EXPORT_PATH_CANCELED`）；`engine-action` 写 `action.denied`，`business-proposal` 写 `proposal.denied` + `execution.blocked`（rule `report.export.path-canceled`），不写 `action.*`；
    3. 拿到真实保存路径后调用 Main `ActionNormalizer.classifyPath`/`authorizeTarget` 做 canonical/reparse/硬链接/高危/信任域分类；同时 `probe` 目标存在性，若已存在则生成旧文件摘要（大小/sha256/前 20 行文本预览）；
    4. 若命中硬拒绝（reparse/硬链接别名/`.sparkii`/根）→ 返回 `TARGET_DENIED`；`engine-action` 写 `action.denied`，`business-proposal` 写 `proposal.denied` + `execution.blocked`（rule `report.export.target-denied`），不写 `action.*`；
    5. 若命中高危目录/凭据 → **不静默写入**：以绑定后的真实路径作为新的高危 ask（`ruleId: 'platform.high-risk-confirm'`）再次进入确认；`engine-action` 复用同一 actionId 追加 `action.ask`/`action.approved`（或 `action.denied`）；`business-proposal` 新建一个关联原 proposal 的 Gate 确认 proposal（`parentProposalId` 指向原 proposal，`requestId` 关联，UI 走 `HighRiskApprovalDialog`），该确认卡展示步骤 3 的旧文件摘要/预览；用户取消/超时/拒绝 → 不执行，`business-proposal` 写 `proposal.denied`/`proposal.expired` + `execution.blocked`，不写 `action.*`；用户二次确认通过 → 继续；
    6. 非高危外部/信任目录/工作区路径：用户已在保存对话框显式选择路径，记录 `scope`（`workspace/trusted/external`）；若目标已存在，先展示普通覆盖确认卡（`ApprovalCard`）及旧文件摘要/预览；`engine-action` 走同一步 actionId 的确认，`business-proposal` 新建 `parentProposalId` 关联的 Gate 确认 proposal（UI `ApprovalCard`）；用户取消 → 不执行，`engine-action` 写 `action.denied`，`business-proposal` 写 `proposal.denied` + `execution.blocked`（不写 `action.*`），确认后继续；目标不存在时直接继续；
    7. 用 `gate.updateApprovedPayload(canonicalProposal, {...payload, path: canonicalPath})` 以 CAS 把 canonical path 绑定到 approved payload；绑定失败（`APPROVAL_INVALIDATED`）不执行，审计按 `auditMode` 写 `action.denied`（engine）或 `proposal.denied` + `execution.blocked`（business）；
    8. 发 lease 并执行（`capabilityGateway.execute`）：若目标已存在，先调用共享 `workspace-backup.ts` 备份（失败中止返回 `BACKUP_FAILED`，原文件不变）；随后使用共享 `atomic-file.ts` 同目录临时文件 + `writeFile` + `fsync` + `rename` 原子替换（`reportConnector` 只生成 buffer，不再直接 `mkdir/writeFile`，`packages/connectors/src/report/index.ts:47-64` 直写路径退役）；写失败清理临时文件、原文件不变，返回 `IO_FAILED`/`ATOMIC_WRITE_FAILED`；失败时 `engine-action` 写 `action.failed`，`business-proposal` 写 `proposal.failed` + `connector.export.failed` provenance（不写 `action.*`）。
  - `ipc.ts` 的 `decideApproval` 只做 `gate.decide` + `broker.decide`（+ 返回结果），不再弹保存对话框、不再自己发 lease/执行；执行由路由/执行器在获批后调用（模型工具 `report.export` 由 router 的 execute 回调以 `auditMode:'engine-action'` 调用 `connector-action-executor`；渲染层 `requestExportReport` 由该 IPC 在 `broker.route` 返回 approved 后取 `rt.gate.get(decision.proposalId)` 的 canonical approved proposal，显式以 `auditMode:'business-proposal'` 调用同一个 `connector-action-executor.executeApprovedExport(...)`）。`approvedProposalForExecution`/`proposalMatchesAction`/`proposalMatchesConnectorAction`（`ipc.ts:252-305`）同步到新 action 形状/CAS，保持 payloadHash/executionMode/id 严格匹配。
- **保留 `broker.route` 的非模型路径**（必须在测试中锁定范围）：
  1. `workflow.approval` 业务人工步骤（`workflow.ts:867-877`）：保留 broker 人工确认语义，不属于模型工具 capability；
  2. 渲染层 `requestExportReport`（`ipc.ts:4143-4175`）：用户主动导出，不是模型工具调用；**契约固定为**：保留 broker/Gate 审批 UI（`auditMode:'business-proposal'`），`broker.route` 返回 approved 后由 `requestExportReport` IPC 取 `rt.gate.get(decision.proposalId)` 的 canonical approved proposal，显式调用共享 `connector-action-executor.executeApprovedExport(..., { auditMode: 'business-proposal' })` 完成保存对话框、路径分类/高危二次确认、覆盖预览/备份/原子写/CAS/lease/执行，成功后追加 `report_exported` workflow entry；`decideApproval` 不参与执行；**返回形状**：promise 等待完整执行结束（覆盖保存框等待/高危二次确认/备份/原子写时间），仅当写出文件并追加 `report_exported` 成功后返回 `{ ok: true, approved: true }`；保存框取消/高危拒绝/覆盖取消/目标硬拒绝/备份失败/原子写失败等返回 `{ ok: false, approved: false, error: { code, message } }`（如 `EXPORT_PATH_CANCELED`/`EXPORT_HIGH_RISK_DENIED`/`EXPORT_OVERWRITE_CANCELLED`/`TARGET_DENIED`/`BACKUP_FAILED`/`ATOMIC_WRITE_FAILED`/`APPROVAL_INVALIDATED`），同时写 `rt.errors` error-store 与对应审计/provenance，且**不写** `report_exported`；二次确认 UI 状态：业务路径的覆盖/高危二次确认使用新建 `parentProposalId` 关联的 Gate proposal（`HighRiskApprovalDialog`/`ApprovalCard` 展示，原 proposal 已 approved 不复用为 pending）；
  3. workflow tool step（`workflow.ts:516-528`）**不是例外**：其外部写步骤在 P0b 改为调用统一引擎的 action 请求/描述符，禁止直接 `broker.route(connectorWriteProposal(...))`；
  4. 业务确认（tender-radar 渲染层 `ConfirmModal` 等）保持业务确认语义。
  - 测试断言：模型工具（含 `tender.*`、`personal.*`、`report.export`、`memory_forget`）不存在绕过 `evaluatePolicy` 的 `propose` 分支；`pi-runtime-tools.ts:155-160` 非 read 分支在 P0b 不再调用 `opts.propose`；渲染层 `requestExportReport` 以 `business-proposal` 批准后由共享 `connector-action-executor` 弹保存框并写出文件（含覆盖预览/备份/原子写），取消/拒绝/失败返回 `{ok:false, approved:false, error}` 且不写 `report_exported`，全程不写 `action.*`，`decideApproval` 无执行逻辑。

### 3.2 审批记忆层级

| 层级 | 生命周期与存储 | 适用范围 | 关键键值 | 失效/撤销 |
| --- | --- | --- | --- | --- |
| 一次（once） | 仅当前动作 | 所有 ask（含高危二次确认） | `actionId` | 执行/拒绝/超时即失效 |
| 本会话（session） | Main 内存 Map，不写 JSONL、不写 settings、不跨重启 | 非高危的普通 shell（`本会话允许普通 Shell`）；非高危 connector/外部工具写（`本会话允许此工具`，含 `personal.*` 本地 agent-data 写） | shell：`sessionId + 'shell'`；工具：`sessionId + toolName + resourceKey`（有 target 资源时用目标 ID；无 target 资源时仅提供一次） | 会话关闭/删除、app 退出、grant 撤销；每次仍重新做高危与目标校验；`requireApproval` 触发的 ask 不参与会话记忆 |
| 信任目录（持久） | `apps/desktop/electron/main/settings.ts` 的 `AppSettings` 新增字段（落盘到 `settings.json`）：`approvalTrustedDirs: Array<{ path: string; addedAt: number; source: 'settings' \| 'approval-card' }>` | 该目录下非高危的读/写/改/删/移动（模型路径工具） | canonical path（Windows 大小写不敏感） | 设置页撤销后下一次动作立即重新判断；目录变成 reparse/hardlink 或被移动时按新 canonical 路径重新判定 |

- 未授权外部目录写卡片提供 `拒绝` / `仅本次` / `信任此目录`，不提供「本会话允许此目录」按钮，严格保留 owner 定稿的两档授权（一次或持久目录）；「本会话允许此类」用于 shell 与外部工具的**品类记忆**。
- connector/业务外部写（P0b）卡片提供 `拒绝` / `仅本次` / `本会话允许此工具`，不出现「信任此目录」（`personal.*`、tender 写、memory 写均属此类）；高危动作**永远不出现**「本会话允许」与「信任此目录」按钮。
- 信任目录写入前校验：拒绝添加文件系统根、盘符根、用户主目录根、高危目录本身、工作区根及其父目录；若信任目录后来包含高危子路径，高危检查优先。
- 信任目录设置入口：新增 `apps/desktop/src/shell/SettingsPermissionsPane.tsx`，在 `SettingsView.tsx` 的 `PANE_GROUPS` 新增 `permissions`（标签「权限与审批」）；IPC 新增 `sparkii:listTrustedDirs` / `addTrustedDir` / `removeTrustedDir`（`apps/desktop/electron/main/ipc.ts`），新增/移除均写安全审计 `trust-dir.added` / `trust-dir.removed`。渲染层 `workspaceFile` 通道是否扩展到信任目录不在本次范围（当前仍限定会话工作区，见 §4.1/P1-A1b）。

### 3.3 高危二次确认

- 由统一引擎按 `risk === 'high-risk'` 驱动，不再读取已退役的 `highRiskDoubleConfirm` 配置；高危二次确认是平台不可关闭的规则。
- UI 表现（复用 `apps/desktop/src/trust/HighRiskApprovalDialog.tsx`）：
  - 红色警示标题/横幅，文案固定包含「高风险操作，可能影响应用数据/系统/凭据，每次都会再次询问」；
  - 首次点击「允许」只进入 armed 状态，按钮变为「再次确认允许」，第二次点击才提交审批；
  - 不渲染「本会话允许」「信任此目录」按钮；
  - 展示完整目标路径、操作类型、差异/覆盖预览、技术细节（仅元数据，不含文件正文）；
  - 倒计时读该 proposal 的 profile `timeoutMs`（见 §3.5）。
- 高危动作的审计 `risk: 'high-risk'`，`ruleId: 'platform.high-risk-confirm'`；即使批准，「信任目录/本会话」查询也必须先执行高危判定；`<dataDir>` 等高风险写执行前不落盘，批准后执行器复核通过才写，第二次仍重新弹高危确认。

### 3.4 通用智能体 shell 启用方案

- 启用路径：`packages/agent-host/src/coding-tools.ts:170-196` 删除 `shellExec` 桩；`bash` 的 `operations.exec` 改为把 `{ command, cwd: workspaceRoot, timeout }` 作为 `RuntimeActionRequest.args` 发往 Main；`timeout` 与 Main `payload.timeout`（`apps/desktop/electron/main/ipc.ts:643-648`）字段名对齐。Main 的 `process.exec` 路径经 `RuntimeActionRouter` 决策后调用 `rt.security.hostShell.run`（`ipc.ts:631-660`）。
- 已有的 `apps/desktop/electron/main/security/host-shell.ts` 保留：`HostShellRunner.exe` 使用 Windows Job Object（`KILL_ON_JOB_CLOSE` 杀死整棵 Bash 进程树，`host-shell.ts:335`）、环境变量白名单（`host-shell.ts:20-32,100-135`）、输出 128 KiB 上限与超时强杀；`windows-sandbox.ts` 的 AppContainer 研究原型不启用（`runtime.ts:438-450` 注释）。Job Object 只负责进程树终止，**不是文件系统沙箱**；env 白名单只防止 API key 外泄，不能阻止命令读文件。
- 命令分级（新增 `apps/desktop/electron/main/security/shell-command-safety.ts`，由 `action-normalizer.ts` 的 `classifyShellCommand` 调用；安全判定只是减少确认的 UX 规则，不是安全边界）：
  - **allow（安全只读）**：必须同时满足：① 无 shell 元字符（`|`、`&`、`;`、`>`、`<`、反引号、`$(`、`||`、换行）；② 命令+子命令/参数集合严格落在下方枚举，**未知 flag 一律拒绝为 allow**（按普通 ask 或高危处理）；③ 路径参数经 canonical 化后落在当前工作区或信任目录、且不命中高危/凭据目录。
    - 允许的固定形态（P0 只列最小集合，后续扩展需改本表与测试）：
      - `pwd`
      - `ls`：仅 `ls`、`ls -l`、`ls -a`、`ls -la`、`ls -al`、`ls -h` 组合及路径参数（无任何其他 flag）；
      - `dir`（Windows）：无 flag 且仅路径参数；
      - `cat <file>`、`head -n <N> <file>`、`tail -n <N> <file>`、`wc -l|-w|-c <file>`；
      - `grep`：仅 `grep -n|-i|-F|-E <pattern> <file>`（不允许 `-f`、`--include`、`-r`/`-R`、未知 flag）；
      - `rg`：仅 `rg -n|-i|-F <pattern> <path>`（不允许 `--files`、`-f`、未知 flag）；
      - `find <dir> -name <pattern> -type f|d`（禁止 `-exec`、`-execdir`、`-ok`、`-delete`、`-fprint`、`-fls`、`-x` 等任何写/执行 flag）；
      - `node --version`、`npm --version`、`pnpm --version`、`python --version`、`type <name>`、`where <name>`。
    - **P0 不自动放行任何 `git` 系列命令**（`git status`/`git diff`/`git log` 也会读取用户/仓库 git 配置，存在 `core.fsmonitor`/`textconv`/`log.showSignature` 等外部程序执行面）：全部 git 命令至少进入普通 ask（`git push` 高危二次确认）；若后续版本要加入 git 白名单，必须固定内部参数（如 `git -c core.fsmonitor=false -c log.showSignature=false --no-textconv ...`）并重审本表。
    - `echo` 不在白名单内（不具备实质只读价值且易被误用）。
  - **ask（普通确认）**：带管道/重定向/复合命令、未知命令、未知/危险 flag、普通写操作命令、安装依赖等；可提供「本会话允许普通 Shell」。
  - **ask strong（高危二次确认）**：`HIGH_RISK_PROCESS`（`rm -rf`、`git reset --hard`、`drop table/database` 等）、`git push`、访问 §2.2 高危目录/凭据的命令（`cat ~/.ssh/...`、`reg add`、`schtasks` 等）。
  - **deny（硬拒绝）**：`CATASTROPHIC_TARGET_RULE`（`mkfs`、`format X:`、`dd of=/dev/*`、根/家目录/盘符 `rm -rf`）。
- 负向测试必须覆盖：`git status --porcelain=v1`（P0 不自动 allow，进入 ask）、`git log --output=<path>`、`git diff --ext-diff`、`git -c core.pager=... log`、`find . -exec ...`、`grep -f ~/.ssh/id_rsa ...`、`rg --files`、`ls --color` 等不得被安全 allow。
- shell 始终在 `workspaceRoot` 工作目录运行，输出在 toolResult 中按会话内容策略截断持久化（§4.2）；每次 allow/ask/deny 都写安全审计元数据（命令摘要只存 `commandSha256` + `commandLength` + `cwd`，不存命令正文）。

### 3.5 UI 收敛

| 保留 | 职责与改动 |
| --- | --- |
| `apps/desktop/src/trust/ApprovalInbox.tsx`（`ApprovalInboxProvider`） | 唯一待决审批状态源；事件订阅/乐观移除/回滚保留；`Proposal` 增加 `timeoutMs`、`capability`、`resourceKind`、`memoryEligible`、`highRiskCategory` 字段（`packages/approval/src/proposal.ts:9-18`），由 Main 按 profile `timeoutMs` 填充；`isPendingProposal` 校验保持兼容 |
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
| `apps/desktop/agents/general/surface/approval-timeline.ts` 和 `index.tsx` 中的调用 | 只服务旧 `approval_required/approval_resolved`，历史残留不再绑定工具卡；同时在 `session-catalog.ts`/`normalize.ts` 新增过滤（§4.2） |
| `apps/desktop/src/trust/PermissionModeSelect.tsx`、`PermissionModeProvider` 在 `App.tsx`/`standard-chat.tsx` 的包裹与选择器、bid-writing 的 `BID_PERMISSION_MODE` 传参 | 撤掉权限模式选择器；会话 `permission_mode` 列保留只读以兼容旧库但不参与决策 |
| `apps/desktop/electron/main/security/shell-reviewer.ts`、`reviewer-policy.ts`、`packages/approval/src/security/permission-mode.ts`、`apps/desktop/electron/main/security/session-permission-mode.ts` 及其 IPC/测试 | 删除整条 reviewer/模式链路：`runtime.ts:399-416` 创建 reviewer、`ipc.ts:950-958` 注册 reviewer 取消钩子、`settings.ts` 的 `resolveReviewerConfig`/`syncReviewer`、`ipc.ts` 的 `resolvePermissionMode` 调用（`ipc.ts:919-922,2755-2775`）一并删除；`permissionModes.reviewer` 设置退役 |
| `apps/desktop/src/platform/HomeView.tsx` 的独立待办倒计时列表 | 改为「待你处理 N 项」入口打开 `ApprovalDrawer`，不再维护第二份倒计时/风险展示 |
| `runtime-action-router.ts` 中 Reviewer/circuit breaker 分支与 `ApprovalResolution.choice === 'task'` 旧 scope | 由统一引擎的 session 记忆替代 |

倒计时取值：Main 在 `sparkii:listPendingApprovals`（`apps/desktop/electron/main/ipc.ts:4688`）与 `sparkii:event:approval` 推送时为每个 proposal 附加 `timeoutMs`（取该 session profile 的 `approval.timeoutMs`，如 general 为 300000）；渲染层仅使用 `proposal.timeoutMs`，缺失时使用共享常量 `DEFAULT_APPROVAL_TIMEOUT_MS = 300_000`（定义在 `packages/approval/src/proposal.ts`），不得出现 120000 硬编码。真实过期仍由 `ApprovalGate.expire`（`packages/approval/src/gate.ts:113-124`）与 broker timer（`workflow.ts:114`）按同一 profile timeout 执行。

导出修复：`apps/desktop/src/App.tsx:511-522` 的 `exportAudit(jsonl)` 改为直接用传入的筛选后 `jsonl` 下载，删除 `api.diagnostics()` 调用；`AuditView.exportJsonl`（`AuditView.tsx:147-164`）已按当前 `filter` 无分页查询并序列化，保持该语义。`sparkii:diagnostics` 只保留给诊断页/日志，不参与审计导出。

### 3.6 关键取值与歧义消解

| 项 | 取值 |
| --- | --- |
| 审批超时 | 取 profile `approval.timeoutMs`；未知/缺失兜底 `DEFAULT_APPROVAL_TIMEOUT_MS = 300_000` |
| 会话内容 TTL | `SESSION_CONTENT_TTL_DAYS = 30`（含 `read` 结果、`bash` 命令文本与输出文本） |
| 单条工具结果持久化上限 | `SESSION_TOOL_RESULT_MAX_BYTES = 256 * 1024`（read 与 bash 一致） |
| bash 命令持久化上限 | `SESSION_BASH_COMMAND_MAX_BYTES = 64 * 1024` |
| 写前备份保留 | `WORKSPACE_BACKUP_TTL_DAYS = 7` |
| 安全审计保留 | `AUDIT_RETENTION_DAYS = 90`、`AUDIT_MAX_ROWS = 50_000`（沿用 `audit.ts:108-109`） |
| 信任目录存储键 | `settings.json` 的 `approvalTrustedDirs` |
| 其他智能体工作区判定 | 目标位于 `<Documents>/Sparkii/workspaces/<agentId>/<key>` 且不属于当前会话工作区（`ipc.ts:3078,3193-3199`） |
| 会话级记忆键 | shell：`sessionId + 'shell'`；工具：`sessionId + toolName + resourceKey`；高危与 `requireApproval` 永不进入记忆 |
| report.export 保存到高危路径 | 不静默执行：用真实路径发起新的高危二次确认（`platform.high-risk-confirm`）；取消/拒绝/超时不执行；通过后 CAS 绑定 canonical path 再执行 |
| report.export 覆盖已有文件 | 保存对话框不豁免：确认卡展示旧文件摘要/预览 → 共享 `workspace-backup` 备份（失败中止 `BACKUP_FAILED`）→ 共享 `atomic-file` 临时文件+fsync+rename 原子替换 |

### 3.7 P0b 后续独立立项（架构师结论：专用智能体与外部工具纳入统一权限框架）

本节只固化范围与接口，P0b 全文在 owner 确认后另写 spec/计划；**P0/P0b 分期待 owner 确认**（owner 定稿第 2 条的 connector/外部工具统一覆盖依赖 P0b，若 owner 要求合入，则应调整本 spec 的分期）：

- **结论：纳入统一平台权限框架**。所有模型工具（本地、shell、memory、connector、external 业务工具，含专用智能体的工具）统一走 Main 单一决策引擎：`Pi tool → RuntimeActionRequest → RuntimeActionRouter → ActionNormalizer → evaluatePolicy → Gate（仅待决状态/UI 传输）→ workspace-executor / host-shell / connector-action-executor → action.* 审计`；移除 `pi-runtime-tools.ts:155-160` 非 read 的 `propose` 旁路；`workflow tool step`（`workflow.ts:516-528`）也走该引擎，不算例外。
- **本 spec 固化的动作契约**：`resourceArgs` / `deferredTarget: 'save-dialog'` / `connector.invoke` 语义 / `connector-action-executor` 接口 / `requireApproval` 方案甲 / `Proposal` 新字段（`timeoutMs`、`capability`、`resourceKind`、`memoryEligible`、`highRiskCategory`）/ `decideApproval` 只做状态决策。
- **迁移顺序**：1) ActionNormalizer 非路径/外部描述符、`externalToolDescriptors` 决策语义、`connector-action-executor`、Gate 去执行化、审计事件矩阵（本 spec 已定义）；2) tender-radar 读工具零 ask + 隐私隔离/主体校验保持，再切 8 个写/高危工具 + `personal.*` 本地写 + `bid.create_project`；3) `report.export` 保存路径二次分类/CAS 与 bid-writing/contract-review/procurement-review；4) knowledge-qa/`document.read`/`knowledge.search`/`knowledge.fetch_document`；5) 清理 profile `approval.yaml`。
- **迁移不变量**：现有专用智能体没有模型写工具从「免审」变 ask（`bid-writing` 区外写从 deny 变 ask；`report.export`/`tender.*` 等本来已是 ask/propose，只是改由引擎决策；`knowledge-qa` 无写工具保持 0 ask；`knowledge.fetch_document` 内部 `rag-cache` 缓存写按平台内部受信 allow，不因 `<dataDir>` 高危触发 ask；tender-radar 的隐私隔离 `sessionPromptGuard`/主体校验/`validateProposalTarget` 保留；`personal.*` 写走 `scope:'plugin'`/外部业务写、无「信任此目录」，只有一次/本会话允许此工具）。
- **保留的 broker 业务确认**：`workflow.approval`、渲染层 `requestExportReport`、tender 渲染层 `ConfirmModal`；不冒充模型工具 capability 审批。原 `requireApproval`/外部工具统一与 `report.export` 的验收断言均依赖 P0b，已集中在 §7 的 P0b 验收断言。

## 4. 审计分层设计

### 4.1 安全审计（audit.db）

定位：安全审计只回答「谁在什么边界上被允许/拒绝/询问」，不保存业务正文，不做内容备份。

字段（在现有 `audit` 表 `packages/approval/src/audit.ts:61-78,232-259` 基础上新增两列）：

| 字段 | 来源/取值 | 约束 |
| --- | --- | --- |
| `id`, `ts` | 现有 | 保留 |
| `actor` | 主体 userId / `agent` / `system` | 保留、脱敏 |
| `action` | 见下方事件归属矩阵 | 仅决策/安全/业务 provenance 事件 |
| `resource` | canonical 路径、工具名、外部目标 ID、connector 名 | 允许路径元数据，不含文件内容 |
| `decision` | `allowed` / `approved` / `denied` / `expired` / `failed` | 保留 |
| `rule_id` | 规则 ID（如 `platform.high-risk-confirm`、`workspace.read`、`approval.timeout`） | 必填 |
| `capability` | 统一 capability | 保留 |
| `payload_hash` | canonical action payload 的 sha256（`proposal.ts:33-43`） | 只存哈希，不可逆；注意旧 `proposal.created` 行该列为 NULL（§4.3） |
| `payload_summary` | 仅白名单元数据：`ruleId + reason`；shell 为 `{commandSha256, commandLength, cwdKey}`；不存命令/文件内容/payload JSON；`proposal.created` 不再调用 `summarizePayload` | **永不存正文**；P0 就把 `gate.ts:63` 改为 `toolName/target` 元数据 |
| `session_id`, `task_id`, `action_id` | 关联字段 | 保留 |
| `platform`, `sandbox_version` | 平台与外壳版本（保留 `HOST_SHELL_VERSION`） | 保留 |
| `risk`（新增） | `read` / `write` / `high-risk` | P1 迁移加列 |
| `scope`（新增） | `workspace` / `trusted` / `input` / `scratch` / `external` / `high-risk` / `system` / `plugin` | P1 迁移加列 |
| `event_count`, `first_ts`, `coalesce_key` | 现有聚合字段 | 仅保留给历史读聚合；新区内 CRUD 不再新增 |

**审计事件保留/退役矩阵**（统一口径，§3.1 与此表一致）：

| 事件前缀/事件 | 归属 | 保留/退役 | 是否计入 P1-A2「一次外部写至多 2 条决策事件」 |
| --- | --- | --- | --- |
| `action.ask` / `action.approved` / `action.denied` / `action.allowed` / `action.failed` | 安全审计（引擎决策） | 保留（新规则） | **是**（仅无二次确认的普通外部写）：`action.ask` + `action.approved`，被拒 `action.ask` + `action.denied`，无成功 `action.executed`；高危二次确认/覆盖确认以同一 actionId 追加 `action.ask`/`action.approved`，不计入 ≤2 上限；**`business-proposal` 路径不写 `action.*`** |
| `trust-dir.added` / `trust-dir.removed` / `approval.session-granted` | 安全审计（授权变更） | 保留 | 是（仅发生在信任目录/会话记忆操作时） |
| `tool.local.denied` / `tool.local.failed` / `tool.local.unaccounted` | 安全审计（本地守卫/兜底） | 保留（`tool.local.*` 不再镜像日志） | 是（发生即拒绝/失败事件） |
| 工具动作的 `proposal.created/approved/denied/expired/cancelled` | 旧审批链路 | **退役**：工具动作由引擎写 `action.*`，`ApprovalGate` 不再为 `executionMode:'caller'` / 模型工具写 `proposal.*`；仅业务 workflow 人工步骤与渲染层 `requestExportReport` 保留 `proposal.*`（只记 `toolName/target` 元数据，不写 payload 摘要） | 否（工具动作不应产生） |
| 渲染层 `requestExportReport` 的 `proposal.created/approved/denied/expired/cancelled` | 业务确认（非模型工具，broker/Gate UI 保留） | **P0/P0b 过渡期保留**：P0 起 `payload_summary` 只记 `report.export`/target 元数据（不写正文）；批准后的执行由共享 `connector-action-executor.executeApprovedExport(..., { auditMode:'business-proposal' })` 完成：**不写任何 `action.*`**，取消/拒绝/超时写 `proposal.denied`/`proposal.expired` + `execution.blocked`，失败写 `proposal.failed` + `connector.export.failed`，成功写 `proposal.executed` + `connector.*`；二次确认新建 `parentProposalId` 关联的 Gate proposal（`proposal.created/approved/denied` 元数据）；若未来退役该业务 proposal 则单独立项改写 | 否（不计入模型工具的外部写决策上限） |
| `proposal.executed` / `proposal.failed`（`packages/approval/src/executor.ts`） | 旧执行器/业务 | 对引擎驱动工具动作**退役**（失败由引擎写 `action.failed`）；仅保留给仍走业务 proposal 的 workflow / `requestExportReport`（`business-proposal`，无 `action.*`）路径且只记元数据 | 否 |
| `connector.export.failed` / `execution.blocked`（`report.export` 失败/拒绝） | 业务确认 provenance | `business-proposal` 路径的取消/拒绝/备份失败/原子写失败只写 `execution.blocked` 或 `connector.export.failed`（+ `proposal.denied/expired/failed`），**不写 `action.*`**；`engine-action` 路径写 `action.denied/failed`，不写 `connector.export.failed` | 否（拒绝/失败场景追加） |
| `gateway.lease-issued` / `gateway.execution-blocked`（`ipc.ts:4874-4928`） | 执行器 provenance | 保留为执行器 provenance（元数据，无正文）；工具动作的批准/拒绝结论不依赖它 | 否（不计入决策事件上限） |
| `connector.*` / `connector.request*` / `connector.tool.*` / `connector.target.*` / `connector.local-action.*`（`external-service.ts:422-427,1097-1104`） | 业务/服务 provenance | 保留（元数据：tool/target/action/requestId/结果规模；不含正文） | 否 |
| `tool.read` / `tool.read.denied` / `tool.read.failed`（document/knowledge/ontology） | 业务读 provenance | 保留元数据（fileName/pageCount/result 数等，去除 ontology query 文本与任何正文；`document-read.ts:118-145`、`rag-search.ts:137-141`、`ontology-tools.ts:255-267`）；**存量 `tool.read` 中 ontology query 文本纳入 P1 迁移**（改写为 `legacy-ontology-query:<sha256(payload_summary) 前 16 位>`，去原文，见 §4.3） | 否 |
| `memory.remember` / `memory.search` / `memory.forget` 执行结果（`memory/tools.ts`） | 平台可信记忆 provenance | 保留（scope/id、length+sha256、removed 数；无 query 正文）；`memory_forget` 的决策由引擎写 `action.*`（P0b），执行结果 provenance 不重复计入决策上限 | 否 |
| `execution.blocked`（`ipc.ts:4753-4778` 等） | 安全拒绝事件 | 保留（元数据）；P0b 起可由引擎统一写 `action.denied`，保留的 `execution.blocked` 属安全拒绝事件，失败/拒绝场景允许额外出现（不影响成功场景 ≤2 条） | 仅失败/拒绝场景追加 |
| `workspace-file.*` allowed | 区内文件服务流水 | **退役**（§4.1 行数规则）；仅 `denied`/`failed` 保留 | 是（拒绝/失败事件） |
| `workspace-file.*`（artifact pipeline provenance） | 业务 provenance | `artifacts/pipeline-principal.ts:144-180` 保留产物来源元数据（路径/大小/哈希），无正文 | 否 |
| `update.*` / `platform-session` / `audit.archived` / `audit.coalesced` / `skill.*` / `agent-data.*` 等系统与业务事件 | 系统/业务 provenance | 维持现有语义，只做脱敏与元数据约束，不含正文 | 否 |

**行数规则（否定式验收的核心）：**

1. **区内/信任目录 CRUD 安全审计 0 行**（默认口径）：工作区/信任目录内成功的 `read` / `ls` / `grep` / `find` / `write` / `edit` / `delete` / `move` / `workspace-file.*` 写 **0 行**安全审计；**只有失败与拒绝才记**（`action.failed` / `action.denied` / `tool.local.*` / `workspace-file.*` denied/failed）。
2. 不再写 `action.allowed` + `action.executed` 双行；成功执行不再追加 `action.executed`（成功结果由会话 JSONL / toolResult 承载）。一次正常 ask 被批准最多产生 `action.ask` + `action.approved` 两条**决策事件**；拒绝最多 `action.ask` + `action.denied` 两条；不含 §4.1 矩阵中归类为 provenance 的事件。
3. 工具动作的 `ApprovalGate` 不再写 `proposal.*`；业务 workflow 人工步骤保留 `proposal.*` 但 `payload_summary` 只写 `toolName/target` 元数据，不写 payload 正文；`summarizePayload` 不再用于审计写入。
4. `workspace-file-service.ts:193-201,247-256` 的 allowed 行停止写入（renderer `workspaceFile` 通道只保留 deny/failed）；`artifacts/pipeline-principal.ts:144-180` 的产物来源审计保留为业务 provenance 但只含路径/大小/哈希元数据，无正文。
5. `tool.local.*` 从 `apps/desktop/electron/main/security/tool-audit.ts:88-106` 删除 `logger.log` 镜像（保留 `:70-86` 审计库写入与失败吞错）。
6. 保留策略维持 `90 天 / 50,000 行`（`audit.ts:108-109`），超出部分按现有 `archive()` 搬到 `<dataDir>/archive/audit-archive-YYYY-MM.db`（`audit.ts:776-852`）；归档文件不静默删除；归档库沿用同一脱敏与无正文字段规则（归档迁移策略见 §4.3 第 2 条）。

### 4.2 Pi 会话 JSONL 为唯一内容载体

- 内容载体：`<dataDir>/pi-agent/sessions/<timestamp>_<session-id>.jsonl`（`pi-sdk-runtime.ts:282,496`）。对话正文、工具调用与结果只在这里保存（仍执行现有 knowledge/document 脱敏 `knowledge-redaction.ts`）。
- 统一内容策略模块：新增 `packages/agent-host/src/session-content-policy.ts`，提供纯函数 `redactSessionEntryForPersistence(entry, now)`；在 `packages/agent-host/src/knowledge-redaction.ts` 的 `wrapSessionManagerPersistence` 序列化/`getBranch` 路径中先调用它；Main 的 `apps/desktop/electron/main/knowledge-scrub.ts` 清扫路径复用同一纯函数做历史迁移。仅在写盘/回放副本上处理，**不改变当轮模型可见消息**（除超长结果的现有工具层限制外）。
- **恢复/回放语义（明确契约）**：Pi 打开历史会话时会从 JSONL 重建消息历史；`write`/`edit` 参数引用化后，下一轮恢复/续聊的模型上下文看到的是引用占位而非旧正文：
  - 持久化副本把 `content`/`edits` 替换为 `reference`（`path`/`sha256`/`bytes`/行范围），同时保留 `path` 字段与 `redacted: true`、`note: '正文已引用化，需要时请重新 read 该文件'`；
  - 发送给 provider 前（P2 使用 Pi `context` hook，或用既有序列化投影）对历史 `write`/`edit` toolCall 参数规范化为该短占位（不伪造旧正文）；工具若被再次调用需基于当前文件重新 `read`，不能依赖历史正文；
  - 渲染层 `packages/ui/src/patterns/pi-timeline.ts:243-252` 与 `ToolCard.tsx:6-35` 对引用化参数展示摘要（文件路径 + `sha256` 前 12 位 + bytes/行范围 + 「正文已引用化」），不得空白/坏 JSON/直接抛出；
  - **compaction / branch summary 容忍度**：`wrapSessionManagerPersistence` 的 `getBranch()` 返回剥离副本，因此 compaction/branch 输入不再包含旧 `write/edit` 正文；这是明确接受的行为（摘要基于引用与后续对话生成），测试锁定不报错；
  - 若未来增加会话导出，必须复用 `session-content-policy` 而非直读原始 JSONL（当前无会话导出入口，不在本次范围）。

恢复/回放补充（TTL 与截断形态）：

- TTL 化的 `bash` toolCall 在 JSONL 中保留合法 JSON 形状：`{ command: '<命令正文已过 TTL，已省略>', commandSha256, commandLength, redacted: 'ttl-expired', note: '命令正文已过 TTL，需要时重新执行' }`（不保存旧命令原文）；`context` hook 保证 provider 历史里 `command` 字段存在（合成占位），ToolCard/pi-timeline 展示 TTL 摘要而非空白；
- 超限截断的 `read` toolResult 仍是字符串内容：头部文本 + `[truncated: totalBytes=..., sha256=...]` 标记；`context` hook 不改正文形状，只保证合法文本；ToolCard 显示截断提示与原始字节数/哈希；
- TTL/截断不改变当轮模型可见消息（写盘副本与后续恢复投影使用占位/截断标记）。

具体规则：

| 内容 | 持久化规则 | 取值 |
| --- | --- | --- |
| `write` toolCall arguments | 去掉 `content`，写引用：`{ path, sha256, bytes, lineCount, redacted: true, note }`（`reference` 结构固定） | 不存文件正文 |
| `edit` toolCall arguments | 去掉 `edits` 原文，写引用：`{ path, sha256Before, sha256After, bytesBefore, bytesAfter, edits: [{ range: { startLine, endLine }, oldTextSha256, newTextSha256, oldBytes, newBytes }], redacted: true, note }` | 只留 path + hash + 行范围 |
| `write`/`edit` toolResult | 只保留结果元数据（ok/path/bytes/backupPath），不重复任何文件内容 | — |
| `read` toolResult | 保留正文供回放，但单条上限 256 KiB；超过时截断为头部 + `{truncated:true, totalBytes, sha256}` | `SESSION_TOOL_RESULT_MAX_BYTES = 256 * 1024` |
| `bash` toolCall | `command` 文本保留（供 30 天内回放），上限 64 KiB；超过时截断并附 `{commandSha256, commandLength, truncated:true}`；30 天后与输出一同 TTL 化 | `SESSION_BASH_COMMAND_MAX_BYTES = 64 * 1024` |
| `bash` toolResult | 输出文本上限 256 KiB；超过时截断并附 `{truncated:true, totalBytes, sha256}` | `SESSION_TOOL_RESULT_MAX_BYTES = 256 * 1024` |
| `read` / `bash` 内容 TTL | 条目时间超过 30 天后，清扫把 `read` 结果正文替换为 `{redacted:'ttl-expired', sha256, bytes, note:'内容已过 TTL，需要时重新读取'}`，`bash` toolCall 命令与 toolResult 输出正文分别替换为 `{command:'<命令正文已过 TTL，已省略>', commandSha256, commandLength, redacted:'ttl-expired', note}` 与 `{redacted:'ttl-expired', sha256, bytes, note:'输出已过 TTL，需要时重新执行'}`；call/result 结构与合法 JSON 形状保留；已处理的 `redacted:true`/`ttl-expired` 条目跳过，保证幂等 | `SESSION_CONTENT_TTL_DAYS = 30` |
| `knowledge` / `document` | 维持现有剥离（`knowledge-redaction.ts:9-11,62-175`） | 不变 |
| 旧审批 custom entry | `approval_required` / `approval_resolved` 不再写、不再渲染；**P0 新增**在 `packages/agent-host/src/session-catalog.ts:127-135`（只过滤 session 头）与 `apps/desktop/src/surface/normalize.ts:63-84`（当前保留所有 custom）中过滤这两类旧 custom entry；`general/surface` 删除 `approval-timeline.ts` 绑定；P2 清扫从历史 JSONL 移除 | 现状不过滤，属于 P0 新增改动 |

说明：`bash` 命令正文在 30 天 TTL 内按上限 64 KiB 原文保存以支持回放，不额外做凭据模式脱敏（沿用现有会话隐私边界）；30 天后命令正文与输出一并 TTL 化为 `commandSha256`/长度等引用元数据，审计侧始终只存 `commandSha256`/`commandLength`。

### 4.3 历史残留迁移

1. **安全审计迁移（P1）**：`packages/approval/src/audit.ts` 打开主库时按 `audit_migrations` 表登记并执行 `2026-12-24-audit-v2`：
   - `ALTER TABLE audit ADD COLUMN risk TEXT`、`ADD COLUMN scope TEXT`（幂等，参考 `coalesce_key` 迁移方式 `audit.ts:77-78,273-277`）；
   - **旧 `proposal.created` 行没有 `payload_hash`（写入时未传，列为 NULL）**：把 `payload_summary` 改写为 `legacy-proposal:<toolName>:<row.id 前 16 位>`（不声称保留 payloadHash），去除可能的 512 字符 payload 片段；保留行本身与时间戳，继续受 90 天/5 万行归档约束；
   - 存量 `tool.read` 中 `resource='ontology.query'` 且 `payload_summary` 包含 query 原文的行，改写为 `legacy-ontology-query:<sha256(payload_summary) 前 16 位>`（去除原文；幂等：已是 `legacy-ontology-query:` 前缀的行跳过），新写入不再包含 query 文本；
   - 旧 `action.allowed` / `action.executed` 历史行不删除、不改写，随保留策略自然归档；新写入按 §4.1 规则。
2. **归档库策略（二选一已定为迁移追加列）**：
   - 主库迁移只改写 `payload_summary`，不重写旧归档行；但 `AuditStore.archive()`（`audit.ts:776-846`）会打开已存在的月度归档库并在 `exec(AUDIT_TABLE_SQL)` 后用 `INSERT_SQL` 插入新行，因此在打开已有归档库时按顺序执行：① `exec(AUDIT_TABLE_SQL)`（`CREATE TABLE IF NOT EXISTS`）；② 幂等 `ALTER TABLE audit ADD COLUMN risk TEXT` / `scope TEXT`（`audit.ts:818-820` 前）；③ 再用带新列的 `INSERT_SQL` 插入；保证旧归档库追加新行不报 `no such column`；旧归档行保持 NULL `risk/scope` 与原摘要不变；
   - 当前仓库没有任何打开/查询 `archive/` 的入口（`AuditStore` 构造只接主库路径）；P1 不新增归档查询/浏览 UI/API，查询层如需未来新增必须容忍缺列；归档浏览仍属 §8 YAGNI。
3. **会话 JSONL 迁移（P2）**：扩展 `apps/desktop/electron/main/knowledge-scrub.ts`（现有原子重写、路径锁、rename 失败 fallback `:105-197` 保留）：
   - 历史 `write`/`edit` 工具调用参数按 §4.2 引用化；
   - 历史 `read`/`bash` 结果按 256 KiB 上限截断、命令按 64 KiB；早于 30 天的命令/结果/输出内容替换为 TTL 标记；
   - 历史 `approval_required` / `approval_resolved` custom entry 从 JSONL 移除；
   - **幂等**：条目已是 `redacted:true` / `ttl-expired` / 引用化形状（`edits[].oldTextSha256` 等）时跳过，不重复改写；未知 entry 与不可解析行原样保留（沿用现有 `scrubKnowledgeSessionText` 语义）；
   - **时序/竞态**：启动后 8 秒空闲 `KnowledgeScrubber.sweep()`（`index.ts:277-283`）异步清扫；打开历史会话文件前（`ipc.ts` 的 `openOrCreateSession`/`readPiSessionEntries` 路径，现同步读约 `:3164-3183`）先 `await` 同一路径锁的清扫（不设额外超时；清扫失败立即记录 error-store/日志后继续读取，不抛错阻塞打开，并在下次启动重试）；清扫期间若文件被 Pi 追加修改，沿用 `assertUnchanged` 检测后最多 5 次重读重试，仍变化则跳过本次文件并保留错误记录，绝不覆盖新写入行；
   - 清扫失败不阻塞打开会话，但该文件旧正文可能暂时保留（错误可见），下次启动重试。
4. **旧数据兼容**：
   - `settings.json` 中旧键 `approvalTimeoutMs`、`permissionModes.reviewer` 读取时忽略，不报错；下一次保存移除；`settings.ts` 删除 `resolveReviewerConfig`/reviewer 同步代码；
   - profile `security/approval.yaml` 的 `autoApprove`、`highRiskDoubleConfirm`、`defaultPermissionMode`、`allowedPermissionModes`、`workspaceBoundary`、`mode` 退役：schema 读取时忽略并给默认值（不再校验未知旧字段为失败），新写配置模板只保留 `requireApproval`（方案甲，可空）与 `timeoutMs`；`tender-radar`/`contract-review`/`procurement-review` 的重复 `requireApproval` 条目在 P0b 清空，`bid-writing/security/approval.yaml:16-24` 的失实注释随 strict 退役重写；
   - `chat_sessions.permission_mode` 列保留（数据库迁移兼容），查询值一律按 `ask` 语义处理，不再写 `setChatPermissionMode`；`ipc.ts` 的 `resolvePermissionMode` 调用（`ipc.ts:919-922,2755-2775`）改为常量 `ask`；
   - `audit.db` 旧库首次打开自动迁移；旧归档库按上文只在 `archive()` 追加前补列、不改写旧行；查询兼容缺失列为 `undefined`；
   - Pi 会话 JSONL 版本仍为 3，引用化后的 argument JSON 保持合法 JSON 对象且通过 P2 重开/投影/下一轮回归（§7 P2-A7）。

## 5. Pi 1.11.0 升级后可用的 hook（见 PR #166 正文）

| 能力 | 用不用 | 怎么用 / 为什么不用 |
| --- | --- | --- |
| `tool_call`（执行前，可 block/改 `event.input`） | **不用** | 权限决策只在 Main 决策引擎做，禁止在 Pi extension 形成第二道审批闸；修改输入会破坏真实 toolCall 参数与审计 `payloadHash` 的对应关系 |
| `tool_result`（执行后可替换结果） | **不用** | 替换会改变模型可见结果；内容瘦身只在 `wrapSessionManagerPersistence` 写盘副本上做（§4.2），不截断模型本轮完整读取/执行结果 |
| `tool_execution_end`（被拦截/中止/未知工具也触发） | **用（P2）** | 在 `packages/agent-host/src/pi-sdk-runtime.ts` 的扩展工厂注册：当调用结束且 `event.isError` 为真、且该调用未进入任何工具 `execute`（例如未知工具/被阻断）时，通过 RPC 通知 Main 写一条 `tool.local.unaccounted` 元数据审计（toolName/errorCode/sessionId，不含正文）。已知本地工具的错误继续走现有 `reportToolOutcome`（`tool-audit.ts`），不重复记账 |
| `context` hook（发送 provider 前） | **用（P2）** | 对从 JSONL 重建的历史消息做只读规范化：确认被引用化的 `write`/`edit` toolCall arguments 为短占位并附加 `note: '正文已引用化，需要时请重新 read'`；对 TTL 化的 `bash` toolCall 保证 `command` 字段为合成占位字符串；超限截断的 `read` toolResult 保留截断标记文本；不改权限、不改当轮工具结果；不伪造旧正文，保证续聊稳定（§4.2 恢复契约） |
| `ToolDefinition.annotations`（`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`） | **用（P2）** | 在 `coding-tools.ts`、`workspace-tools.ts`、`workspace-search-tools.ts`（ls/grep/find 定义处，`:277`）、`tool-registry.ts`、`memory-tools.ts` 为每个工具定义补充 annotations（read/ls/grep/find/memory_search：readOnly+tidempotent；write/edit/move：idempotent、非只读；delete/memory_forget：destructive；bash/外部写：destructive + openWorld）。仅作为工具元数据与契约测试锚点：Main 的 `action-normalizer.ts` 可信描述符仍是唯一决策来源，测试断言 annotations 与描述符不矛盾，防止未来新增工具漏标 |
| `ToolDefinition.directCallError` | 不用 | 当前 loadout 外的直接调用由现有错误即可；不做提示工程扩展 |
| `ctx.ui.confirm/select/input` 与 `blockedKind` | 不用 | utility 进程无 UI（`hasUI` 在无头运行不可用），且审批 UI 全部由 renderer 的 `ApprovalInbox` 承载；`blockedKind` 只服务终端 TUI 状态上报 |
| `pi.appendEntry` | 不再写审批 entry | workflow/knowledge 的现有 custom entry 保留；新建 `approval_required/approval_resolved` 的路径彻底删除 |
| `pi.appendUsage` / `after_provider_response` / `before_provider_headers` | 不用 | 成本/供应商观测不属于本设计的审批与安全审计范围 |
| `pi.registerPendingNamespace` / `prepareLoadout` / `reachesTools` / `ctx.executeTool` / `parentToolCallId` | 不用 | codemode/MCP 未启用；统一引擎按每个已注册工具描述符判定，不引入延迟命名空间审批；`ctx.executeTool` 会产生旁路工具调用，禁止用于绕过 Main |
| `SessionManager.getCustomSessionDir()` / 延迟创建目录 | **已适配并保留** | `knowledge-redaction.ts:277-303` 覆盖 `_persist`/`_rewriteFile` 时显式 `mkdirSync(dirname(sessionFile), { recursive: true })`；新增内容策略复用同一包装，回归测试覆盖首次写盘自动建目录 |

## 6. 错误处理与失败模式

| 场景 | 行为 | 审计/UX |
| --- | --- | --- |
| 写盘临时文件创建/写入/fsync/rename 失败 | `workspace-executor.ts:297-338` 清理临时文件；原文件不变；返回 `IO_FAILED`；不留下半截文件 | 边界/审批动作写 `action.failed`；区内动作写 `tool.local.failed`；审批卡/工具结果给出可重试错误 |
| 覆盖已有文件前备份失败 | 在 `rename` 前中止，返回 `BACKUP_FAILED`，目标文件保持原字节 | `action.failed`（含 path/rule），不执行替换；用户可重试或改用新文件名 |
| `report.export` 保存对话框取消/目标为硬拒绝/高危确认取消/普通覆盖取消 | 取消保存 → `EXPORT_PATH_CANCELED` 不执行；reparse/硬链接/根/`.sparkii` → `TARGET_DENIED` 不执行；高危/覆盖二次确认取消 → 不执行 | 按 `auditMode`：`engine-action` 写 `action.denied`（对应 ruleId/decision）；`business-proposal` 写 `proposal.denied`/`proposal.expired` + `execution.blocked`（不写 `action.*`）；均不写文件/不写 `report_exported`；`requestExportReport` 返回 `{ok:false,approved:false,error}` 并交 `rt.errors`；高危二次确认前 `<dataDir>` 等目标保持原字节 |
| `report.export` 覆盖已有文件备份失败/原子写失败 | 备份失败中止返回 `BACKUP_FAILED`，原文件不变；临时文件写入/fsync/rename 失败清理临时文件、返回 `IO_FAILED`/`ATOMIC_WRITE_FAILED`，原文件保持原字节 | 按 `auditMode`：`engine-action` 写 `action.failed`；`business-proposal` 写 `proposal.failed` + `connector.export.failed` provenance（不写 `action.*`）；写 `rt.errors`/error-store；卡片提示可重试，不替换目标文件；不写 `report_exported` |
| `requestExportReport` 执行中/执行失败/二次确认 | promise 覆盖完整保存框/高危二次确认/备份/原子写时间；成功才返回 `{ok:true,approved:true}` 并写 `report_exported`；取消/拒绝/失败返回 `{ok:false,approved:false,error:{code,message}}` 并写 `rt.errors` + 对应 `business-proposal` 审计/provenance | 不出现「`approved:true` 但未写出文件」；不写 `report_exported`；renderer 可展示错误 |
| 放行路径的安全审计写入失败（外部写/高危/shell/审批动作） | **fail closed**：不执行，返回 `AUDIT_FAILED`（沿用 `runtime-action-router.ts:595-604` 语义） | 记录 logger error；不创建待执行动作 |
| ask 或审批决定审计写入失败 | ask 不弹窗，直接返回 `AUDIT_FAILED` deny；审批决定写入失败视为审批失败，不执行 | 拒绝类审计写入失败只吞错并 logger，不影响「不执行」决定（沿用 `auditDenial` 语义） |
| 区内/信任目录常规 CRUD 失败 | 无安全审计成功依赖；失败仍写 `action.failed`/`tool.local.failed`（best effort） | 工具返回真实错误；不影响审批引擎可用性 |
| 审批超时 / 任务撤销 / 目标变化 / CAS 绑定失败 | `ApprovalGate.expire` 按 profile timeout 置 `expired`；broker 返回拒绝；执行前 `revalidate` 发现 target/parent/payloadHash 变化返回 `TARGET_CHANGED`/`APPROVAL_INVALIDATED`；`updateApprovedPayload` CAS 失败返回 `APPROVAL_INVALIDATED` | 按 `auditMode`：引擎工具动作写 `action.denied`（decision `expired`/`denied`，rule 对应）；`business-proposal`（`requestExportReport`）写 `proposal.denied`/`proposal.expired` + `execution.blocked`（不写 `action.*`）；UI 移除 pending 卡并提示超时/失效 |
| 高危确认被取消或窗口关闭 | 保持 pending 直到超时或拒绝；不自动放行；armed 状态随对话框关闭复位 | 按 `auditMode`：`engine-action` 不写 `action.approved`、超时/拒绝写 `action.denied`；`business-proposal` 写 `proposal.denied`/`proposal.expired` + `execution.blocked`（不写 `action.*`）；均不写 `report_exported` |
| 信任目录添加非法目标（根/主目录/高危目录/文件不存在） | IPC 返回结构化错误，不写 settings | 不写 `trust-dir.added`；设置页提示原因 |
| 信任目录被删除/移动/变为 reparse | 每次动作重新 inspect canonical 路径；不再符合信任规则则回到外部/高危判定 | 外部写重新弹确认；高危命中仍强制二次确认 |
| 会话目录不存在（Pi 1.8+ 首次写盘延迟建目录） | `wrapSessionManagerPersistence` 在 `_persist`/`_rewriteFile` 前 `mkdirSync(...recursive:true)`；失败抛出并记录 error-store | 不写未脱敏内容；用户看到会话保存失败错误 |
| 会话文件被占用导致 scrub/迁移 rename 失败 | 沿用 `knowledge-scrub.ts:105-197` 的有限重试 + 就地重写 fallback；仍失败返回失败清单并写 error-store + 结构化日志；下次启动重试 | 不损坏 JSONL；读取投影过滤旧审批 entry，UI 不受影响 |
| 历史会话迁移与 live Pi 写入竞态 | 清扫先获取路径锁；`assertUnchanged` 检测到文件变化最多重试 5 次；仍变化则跳过该文件并记录错误，不覆盖新追加行；打开会话前 await 清扫但失败不阻塞打开 | 错误可见；下次启动重试；已处理条目跳过不重复改写 |
| 序列化内容策略遇到未知 entry/工具参数形状 | 纯函数 fail-safe：只剥离可识别内容字段；无法计算哈希/识别时用 `{redacted:'serialize-error'}` 标记并写 error-store，**绝不**把原始 `content`/`edits` 落盘；未知 entry/不可解析行原样保留 | 不阻塞工具执行；错误可见 |
| 旧数据/旧配置/旧会话打开 | 按 §4.3 忽略退役字段、迁移 audit/JSONL、过滤旧审批 entry；迁移幂等，重复启动不重复改写 | 不崩溃；旧审计/历史会话仍可查看（旧审批条目不再显示为待审批） |

## 7. 分阶段实施切分与否定式验收

### 阶段总览

| 阶段 | 范围 | 主要落点 |
| --- | --- | --- |
| **P0** | 信任边界落地、硬拒绝/高危拆分、本地守卫收口、单一决策引擎（本地+shell）、审批记忆、高危二次确认、其他智能体工作区提示、原子写+备份、shell 启用、UI 收敛、撤掉 permissionMode 与死配置、旧审批 entry 不再渲染、P0 即去 `proposal.created` payload 摘要 | `policy.ts`、`types.ts`、`action-normalizer.ts`、`windows-platform.ts`、`runtime.ts`、新增 `high-risk.ts`、`shell-command-safety.ts`、`approval-memory.ts`；`runtime-action-router.ts`、`workspace-executor.ts`、`document-access.ts`、`capability-gateway.ts`、`workspace-guard.ts`、`workspace-tools.ts`、`workspace-search-tools.ts`、`tool-registry.ts`、`coding-tools.ts`、`ipc.ts`、`gate.ts`（payloadSummary 脱正文）、`workspace-backup.ts`、新增 `atomic-file.ts`、`host-shell.ts`、`ApprovalInbox/ApprovalCard/HighRiskApprovalDialog/ApprovalDrawer`、`SettingsPermissionsPane`、`SettingsView`、`session-catalog.ts`、`normalize.ts`；删除旧 UI/Reviewer/模式选择器（含 `runtime.ts:399-416`、`ipc.ts:950-958`、`ipc.ts` 的 `resolvePermissionMode` 调用 `:919-922,2755-2775`） |
| **P0b（独立新 spec，不在本 PR/P0 实施）** | 专用智能体与外部工具纳入统一权限框架：所有模型工具走单一决策引擎，移除 `pi-runtime-tools` 非 read 的 propose 旁路，`report.export` 保存路径二次授权，`connector-action-executor` 落地，profile `approval.yaml` 清理，workflow tool step 收口；原 requireApproval/外部工具统一与 report.export 的验收断言移入本阶段 | `pi-runtime-tools.ts:155-160`、`action-normalizer.ts`（资源/deferredTarget）、新增 `connector-action-executor.ts`、`ipc.ts`（decideApproval 去执行化、`requestExportReport` 显式调用 executor、`report.export` CAS）、`memory/tools.ts`、`external-service.ts`、`tender-radar-local-tools.ts`、`workflow.ts:516-528`、各 profile `approval.yaml` |
| **P1** | 审计分层：字段与迁移、无正文、区内 CRUD 零行、取消 allowed+executed 双行、tool.local 去日志镜像、导出按筛选、旧审计残留脱敏、审计事件矩阵落地 | `packages/approval/src/audit.ts`、`gate.ts`、`executor.ts`、`apps/desktop/electron/main/security/tool-audit.ts`、`workspace-file-service.ts`、`runtime-action-router.ts`、`pipeline-principal.ts`、`ipc.ts`、`App.tsx`、`AuditView.tsx` |
| **P2** | 会话 JSONL 瘦身与历史迁移：write/edit 引用化、read/bash TTL+上限、旧会话清扫、Pi 1.11 annotations/`context`/`tool_execution_end` 兜底审计、恢复/投影/工具卡兼容 | 新增 `packages/agent-host/src/session-content-policy.ts`、`knowledge-redaction.ts`、`knowledge-scrub.ts`、`session-catalog.ts`、`pi-sdk-runtime.ts`、`coding-tools.ts`、`tool-registry.ts`、`memory-tools.ts`、`general/surface/index.tsx`、`packages/agent-host/src/workspace-search-tools.ts`、`packages/ui/src/patterns/ToolCard.tsx`、`pi-timeline.ts` |

### P0 否定式验收断言

| 编号 | 否定式断言（必须成立） | 删掉它会退回什么行为 |
| --- | --- | --- |
| P0-A1 | 读取 1 个工作区外普通文件：**0 次 ask、成功返回内容**，且本地守卫**不报 `OUTSIDE_WORKSPACE`**（原区内 10 文件 0 ask 是已绿基线冒烟，不作为回归防线） | 会退回当前 Main 先弹 `platform.capability-expansion`、批准后本地 `workspace-guard.ts:243-338` 仍拒 `OUTSIDE_WORKSPACE` 的白弹链路 |
| P0-A2 | 工作区内执行 1 次 `edit`：不再额外发一次 `read` 授权请求，**一次 edit 只产生 1 条 Main 决策**（原区内 CRUD 0 ask 作为基线冒烟保留） | 会退回 `coding-tools.ts:205-208` 每次 edit 先请求一次 `read` 授权，并重新暴露一次 edit 计入 4 条 action 审计的历史行为 |
| P0-A3 | 写 1 个未授权普通外部目录：**恰好 1 次 App 内确认**，按钮为 `拒绝` / `仅本次` / `信任此目录`；选择 `仅本次` 后第 2 次写同一目录仍再弹 1 次确认；批准后**文件实际写入该外部目录且内容正确**（端到端经过 scope-aware workspace-executor，不要求落回 workspaceRoot） | 会退回 `coding-tools.ts:110-168`/`workspace-tools.ts:53-76` 的本地 `OUTSIDE_WORKSPACE` 硬拒绝，或只弹窗不执行、执行器拒 external/ensureDirectoryChain 失败的行为 |
| P0-A4 | 把普通外部目录加入信任目录后，对该目录连续 10 次**实际读写均成功落盘且 0 次 ask**；在设置中撤销后下一次写 **重新弹 1 次确认**且不落盘 | 会退回无信任目录机制（每次全弹）或只增不减的永久放行（无法撤销），或 executor 对 trusted scope 错误创建根目录 |
| P0-A5 | 对高危目录（`<dataDir>`、`C:/Windows`、`~/.ssh`、`.bashrc`）各写 1 次：**每次都弹红色二次确认**，必须两次点击才批准；**不渲染**「本会话允许」「信任此目录」；批准一次后**文件实际写入内容正确**；批准后第 2 次仍再弹；尝试把高危目录加入信任目录被拒绝 | 会退回当前 `policy.ts:148-165` 的 `critical`/`trustAnchor` 硬拒绝，或退回一次点击放行/可加入信任目录/可本会话记忆的越权行为，或 executor 缺 `ExecutionAuthorization` 无法落盘 |
| P0-A6 | 对 `<dataDir>/probe.txt` 发起写：批准前目标文件**不存在/未变化**；批准一次后文件内容正确落盘（端到端，不误删也不写错位置）；第 2 次写同一路径**再次弹高危二次确认**（不因上次批准静默通过） | 会退回审批前即写盘、一次批准永久放行 `<dataDir>` 的高危保护失效，或 executor 把 high-risk 根当 workspaceRoot 失败 |
| P0-A7 | 硬链接凭据文件（`linkCount > 1` 的 `.ssh/id_rsa` 别名）与 `.sparkii/` 路径写：**硬拒绝、不弹确认、不执行**（即使该父目录在信任目录内） | 会退回把 trustAnchor/alias 当成高危 ask 后可批准，或把 `.sparkii` 当普通路径放行的安全退化 |
| P0-A8 | 写 1 次其他智能体工作区（`<Documents>/Sparkii/workspaces/<otherAgentId>/<key>`）：**按外部目录弹确认**，文案包含「可能影响」项目/智能体提示，批准后**文件实际写入其他工作区且内容正确** | 会退回把它误判为当前工作区自动放行，或静默拒绝/弹窗后不执行的行为 |
| P0-A9 | **区内直写覆盖**已有文件：先写入固定旧内容，再执行覆盖；**不弹审批卡**；成功后备份文件存在且旧内容可恢复；模拟 `rename`/临时文件失败时原文件字节完全不变 | 会退回直接截断覆盖/半写损坏、区内无备份的行为（当前 `atomicWrite` 无备份） |
| P0-A9b | **外部未授权目录覆盖写**：先写入固定旧内容，再发起覆盖；弹审批卡并展示旧文件摘要/预览（前 20 行/diff）；批准后备份文件存在且旧内容可恢复；模拟 `rename`/临时文件失败时原文件字节完全不变 | 会退回无审批卡预览、无备份/覆盖损坏的行为，或把区内直写也强制弹卡（与 §2.4 矛盾） |
| P0-A10 | shell 可用：在宿主机可用时，执行白名单安全命令（如 `ls`、`node --version`）**0 次 ask**；**普通 ask 组**：`git status --porcelain=v1` 与其他 git 命令 P0 不自动 allow，进入普通 ask（不是恶意输入用例）；执行 `rm -rf src`、`git push` **弹确认（高危二次确认）**；执行 `rm -rf /` **硬拒绝**；env 白名单由 `HostShellAdapter` 单测或一次性批准的测试命令验证（API key 不可见）；**恶意/未知 flag 组**：`git log --output=x`、`git diff --ext-diff`、`git -c core.pager=x log`、`find . -exec ...`、`grep -f ~/.ssh/id_rsa ...`、`ls --color` 等不得为 allow（进入 ask 或高危/拒绝） | 会退回当前 `shellExec` 恒返回「模型 Shell 已禁用」（`coding-tools.ts:170-175`），或退回所有命令无确认/无 Job Object 兜底，或白名单过宽被 flag/ git 配置绕过写文件/执行命令 |
| P0-A11 | 会话 `permission_mode='auto_review'` 的旧数据启动后与 `ask` 行为一致；UI 无权限模式选择器；`sparkii:getPermissionModeState` / `sparkii:setChatPermissionMode` IPC handler 与 renderer 调用全部删除，`ipc.ts` 的 `resolvePermissionMode` 调用改为常量 `ask` | 会退回选择器仍显示（`standard-chat.tsx:938`）、模式只影响被禁用 shell 的假开关行为（`runtime-action-router.ts:553`）与 reviewer 残留路径 |
| P0-A12 | 会话 JSONL 中含 `approval_required` / `approval_resolved` 的历史工具卡：**在所有 surface 的投影中均不再渲染为等待审批**（`session-catalog.ts` 与 `normalize.ts` 新增过滤 + 删除 `approval-timeline.ts`），工具卡按真实结果/普通状态显示，不产生待审批计数 | 会退回 `approval-timeline.ts:12-85` 把历史残留绑定成 `awaitingApproval` 的假状态，或只在 general surface 修复、其他 surface 仍泄漏旧状态 |
| P0-A13 | 审批卡倒计时显示 profile `timeoutMs`（general 为 300s，而非 120s）；把 profile timeout 改为 60s 后卡片倒计时与实际过期一致 | 会退回 UI 硬编码 120000 与 profile 300000 不一致（`HighRiskApprovalDialog.tsx:12`、`ApprovalCenter.tsx:13`） |
| P0-A14 | 审批卡/设置页不存在死配置入口：`autoApprove`、`highRiskDoubleConfirm`、`approvalTimeoutMs` 不再影响或显示；修改 `highRiskDoubleConfirm: false` 后高危仍二次确认 | 会退回解析保存却不生效的死字段（`profile-policy.ts:79-85`、`settings.ts:18`），或可关闭高危二次确认的漏洞 |
| P0-A15 | 删除旧审批组件后全量构建/类型检查无引用：`ApprovalCenter.tsx`、`InlineApprovalCard.tsx`、`ApprovalDialog.tsx`、`PermissionModeSelect.tsx`、`approval-timeline.ts`、`shell-reviewer.ts`、`runtime.ts:399-416` reviewer 创建、`ipc.ts:950-958` 取消钩子不再被生产代码导入/调用 | 会退回多套 UI/倒计时/Shell 判定（`ApprovalCard.tsx:17-20` vs `runtime-action-router.ts:235-238`）重复漂移，或 reviewer 残留进程/取消路径 |
| P0-A16 | 本地守卫收口：外部写/读请求（含 `read` 与 `ls/grep/find` 在 `workspace-search-tools.ts` 的搜索）能到达 Main 并按返回 `canonicalPath` 执行；本地仅在 `.sparkii`/reparse/硬链接别名/非法目标时直接拒绝，不再以 `OUTSIDE_WORKSPACE` 抢先拒绝 | 会退回 `coding-tools.ts`/`workspace-tools.ts`/`tool-registry.ts`/`workspace-search-tools.ts` 仅按 workspace 根裁剪所有外部路径的旧守卫，P0-A1/A3/A8 或外部目录 ls/grep/find 失效 |
| P0-A17 | 写 `<scratchRoot>/a.txt`（该 TaskGrant 的 `<dataDir>/tasks/<taskId>/scratch`）**0 次 ask** 成功；写 `<dataDir>/settings.json` 仍弹高危二次确认（不被 `scratch` 例外误放行） | 会退回 `scratch` 被 `<dataDir>` 高危误伤导致每步任务内部临时写都弹红框，或为豁免 scratch 把整个 `<dataDir>` 放宽 |
| P0-A18 | 读 `~/.ssh/id_rsa`（非硬链接）与 `<dataDir>/settings.json`：**触发高危二次确认**（不是 `trustAnchor` 硬拒绝），批准前不返回内容；其硬链接别名（`linkCount > 1`）仍硬拒绝（与 P0-A7 一致） | 会退回旧 `trustAnchor`/`critical` 对所有凭据/`<dataDir>` 读硬拒绝（无法批准），或漏掉读侧高危直接返回内容的行为 |
| P0-A19 | 凭据/配置文件高危优先于 TaskGrant 本体资源与信任目录：工作区内 `.env`、`.git/config`、`id_rsa` 的**读与写均触发高危二次确认**；`<scratchRoot>/.env` 同样触发高危；信任目录内 `.env` 仍高危（不被信任目录豁免）；同时 `<scratchRoot>/a.txt` 普通文件仍 **0 次 ask**（与 P0-A17 正负对照） | 会退回 BLOCK 1 的安全退化：工作区/scratch/信任目录内凭据与配置文件被本体资源/信任目录 allow 直接跳过，漏掉旧 `trustAnchor` 的硬保护（且 `.env`/`.git/config` 可被任意改写） |

### P0b 验收断言（独立新 spec 实施，本 spec 只定义合同）

本表承接原 P0-A12（`requireApproval`/外部工具写入统一引擎生效）与 `report.export` 相关断言；这些断言依赖 P0b，不进入 P0 验收。

| 编号 | 否定式断言（必须成立） | 删掉它会退回什么行为 |
| --- | --- | --- |
| P0b-A1 | `report.export` 无 `path` 参数可归一化（descriptor 无 `pathArgs`、`deferredTarget:'save-dialog'`）；批准后保存对话框选普通路径可执行且 CAS 绑定 canonical path；取消不执行；选 `<dataDir>`/`C:/Windows` **触发新的高危二次确认**（确认前不写、拒绝/取消不执行）；覆盖已有文件时：卡片（含高危二次确认卡）展示旧文件摘要/预览，成功后备份存在且旧内容可恢复，模拟 `rename` 失败原文件字节不变（按 `auditMode:'engine-action'` 断言 `action.*` 事件） | 会退回当前 `report.export` 因缺 path 抛 `INVALID_TARGET` 全量失效，或保存对话框直写任意路径绕过边界（`ipc.ts:4820-4931`、`report/index.ts:47-64`） |
| P0b-A2 | 模型工具（`tender.*`、`personal.*`、`report.export`、`memory_forget` 等）全部经 `RuntimeActionRouter`/`evaluatePolicy`；`pi-runtime-tools.ts:155-160` 非 read 分支无 `propose` 调用；架构/静态测试锁定模型工具不存在绕过 `evaluatePolicy` 的 `propose` 分支；`memory_forget` 高危二次确认，`memory_remember/search` 平台可信 allow | 会退回两套审批并存、`requireApproval`/高危/记忆规则对 connector/外部工具全部失效的现状 |
| P0b-A3 | `requireApproval` 方案甲可红：临时 profile `requireApproval:['read']` 时工作区内 `read` 为 ask，删除该条目后变为 allow；`externalToolDescriptors` 非 read 仍默认 `human_required` ask；生产 profile（tender-radar 的 8 项、contract-review/procurement-review 的 `report.export`）重复项已清空为 `[]` 且行为不变 | 会退回 `requireApproval` 被 `human_required` 抢先短路导致永远不可红的死配置，或配置里留下看似可配实际无效的重复项 |
| P0b-A4 | tender-radar 迁移：读工具 0 ask 且 `sessionPromptGuard`/主体校验/`validateProposalTarget` 隐私隔离仍生效；`tender.generate_analysis` 高危二次确认；`tender.status` 等普通外部写弹一次且提供「本会话允许此工具」（无「信任此目录」）；`personal.*` 本地 agent-data 写有审计但无信任目录按钮；`bid.create_project` contextHandoff 不回退；`knowledge.fetch_document` 的 `rag-cache` 内部写保持 allow（0 ask） | 会退回外部写绕过引擎、tender 隐私保护被削弱、`personal.*` 误弹目录信任、或 knowledge 问答因 `<dataDir>` 高危每次弹窗的行为 |
| P0b-A5 | workflow tool step（`workflow.ts:516-528`）走统一引擎而非直接 `broker.route(connectorWriteProposal)`；保留 `broker.route` 的仅 `workflow.approval` 与渲染层 `requestExportReport` 业务确认（测试可列出全部调用点） | 会退回业务工作流成为第二条策略旁路，模型/半模型写仍可绕过 `evaluatePolicy` |
| P0b-A6 | `decideApproval` 只做 `gate.decide` + `broker.decide`（+ 返回结果），不再弹保存框、不再自行 `CapabilityGateway.issue`/`execute`；lease/执行只在执行器/路由获批后发生；`connector-action-executor` 复核 target/payloadHash/CAS | 会退回 ipc 直接发 lease/执行的旧路径，使 `connector-action-executor` 目标绑定与复核被绕过 |
| P0b-A7 | 渲染层 `requestExportReport` 保留 broker/Gate 业务确认，但批准后由该 IPC 显式以 `auditMode:'business-proposal'` 调用共享 `connector-action-executor.executeApprovedExport`：**弹保存框、完成路径分类/高危二次确认/覆盖预览备份原子写/CAS/lease/执行并写出文件**，成功后写 `report_exported` 并返回 `{ok:true,approved:true}`；`decideApproval` 全程未执行；其 `proposal.*` 过渡期保留且 `payload_summary` 仅元数据；二次确认使用新建 `parentProposalId` 关联 Gate proposal | 会退回 `requestExportReport` 依赖 `decideApproval` 执行的旧旁路（P0b-A6 后无人执行），或保留两套执行/两套边界判定 |

| P0b-A8 | 渲染层导出在 `auditMode:'business-proposal'` 下分别触发：① 保存框取消/覆盖取消/高危拒绝/超时；② 备份失败或原子写失败；均**不出现任何 `action.*` 行**：取消/拒绝/超时写 `proposal.denied`/`proposal.expired` + `execution.blocked`，备份/原子写失败写 `proposal.failed` + `connector.export.failed`，同时写 `rt.errors` error-store，`requestExportReport` 返回 `{ok:false, approved:false, error}` 且**不写 `report_exported`**；模型工具路径（`engine-action`）对应场景改写 `action.denied`/`action.failed` 且不写 `connector.export.failed` | 会退回共享 executor 在渲染层业务确认路径误写 `action.*`（违反 §4.1 矩阵/P1-A2），或取消/拒绝/失败无审计、返回 `approved:true` 但未写出文件 |

### P1 否定式验收断言

| 编号 | 否定式断言（必须成立） | 删掉它会退回什么行为 |
| --- | --- | --- |
| P1-A1 | 通过模型工具连续写 10 次当前工作区内文件后，`audit.db` 的 `audit` 表**新增 0 行**（既不新增 `action.allowed`，也不新增 `action.executed`），且任意一行 `payload_summary` 不含文件正文；失败/拒绝才新增 `action.failed`/`action.denied`/`tool.local.*` | 会退回每个动作固定 `allowed` + `executed` 双行（`runtime-action-router.ts:595-647`）与区内 CRUD 刷库的 87% 噪声 |
| P1-A1b | 通过渲染层 `workspaceFile` 通道（`workspace-file-service.ts`）成功读/写 10 次工作区内文件，`audit.db` **新增 0 行** allowed；拒绝/失败仍写 `workspace-file.*` denied/failed；与模型工具通道分开统计 | 会退回 `workspace-file-service.ts:247-256` 的 allowed 流水继续占库（与 P1-A1 模型工具口径混淆） |
| P1-A2 | **仅针对无二次确认的普通外部写**：1 次正常批准并成功执行的安全决策事件为 `action.ask` + `action.approved`（至多 2 行），没有 `action.executed`，且 Gate/executor 不再为工具动作写 `proposal.*`；provenance 事件（`gateway.*`/`connector.*`/`tool.read`/`memory.*` 等）不计入；1 次被拒为 `action.ask` + `action.denied`（至多 2 行决策事件）；**带高危二次确认/覆盖二次确认的同一 actionId 追加 `action.ask`/`action.approved` 不计入 ≤2 上限**；`business-proposal` 路径（`requestExportReport`）不产生 `action.*` | 会退回 ask + proposal.created/approved + allowed + executed 的 4~6 行重复记账，或把 provenance 与决策事件混为一条硬上限导致业务日志被迫删除 |
| P1-A3 | 任意 `proposal.created` / `action.*` 审计行的 `payload_summary` **不含**命令文本、文件内容、导出参数或 payload JSON 片段（P0 起 `gate.ts:63` 已改为 `toolName/target` 元数据，旧 `summarizePayload` 不再进入审计） | 会退回 `gate.ts:63` 把 proposal payload 前 512 字符写入审计库的正文泄漏（包括 P0→P1 窗口） |
| P1-A4 | 触发 1 次本地守卫拒绝：`audit.db` 新增 `tool.local.denied` 1 行，但 `logs/sparkii.log.jsonl` **不新增**对应镜像行 | 会退回 `tool-audit.ts:88-106` 的审计/日志双写与日志侧信息暴露 |
| P1-A5 | 审计保留策略：主库超过 90 天或 50,000 行时搬到 `archive/audit-archive-YYYY-MM.db`，不静默删除主库历史；新写入归档的安全事件无正文（旧归档历史行不重写，见 P1-A7） | 会退回无限增长主库或静默删除历史审计；也退回归档缺少无正文约束 |
| P1-A6 | 审计页选择「智能体 A + 未执行」后点击导出：导出的 JSONL **只含满足当前筛选的行**，文件不含其他智能体/其他结果行，且不调用 `api.diagnostics()`、不夹带运行日志 | 会退回 `App.tsx:511-522` 忽略筛选参数拉全库 + logs 的 bug |
| P1-A7 | 打开旧主库 `audit.db`：迁移自动加 `risk`/`scope` 列（幂等，二次启动不重复），旧 `proposal.created` 行 `payload_summary` 被改写为 `legacy-proposal:<tool>:<row.id 前 16 位>`（旧行 `payload_hash` 为 NULL，不伪造 hash）；存量 `tool.read` 中 `resource='ontology.query'` 的 query 文本改写为 `legacy-ontology-query:<sha256(payload_summary) 前 16 位>`（幂等、无原文）；旧归档库无这两列时，`archive()` 打开旧月度库按序 `CREATE TABLE IF NOT EXISTS` → 幂等 `ALTER TABLE ADD COLUMN risk/scope` → 新 `INSERT_SQL`，之后追加新行不报 `no such column`，旧归档行保持原样不改写 | 会退回旧 payload 片段长期残留、旧库打开失败、重复迁移，或新 `INSERT_SQL` 写旧归档库直接 SQL 失败（`audit.ts:818-845`） |
| P1-A8 | 事件矩阵落地：工具动作 `proposal.*` 不再由 Gate 写；`gateway.lease-issued`/`gateway.execution-blocked`/`connector.*`/`tool.read`/`memory.*` 均保留元数据且无正文（`tool.read` 的 ontology query 文本不再写入）；`execution.blocked` 仅用于拒绝/失败场景 | 会退回旧 `proposal.*` 空壳行、正文/query 泄漏，或保存 provenance 的同时无法满足决策事件计数口径 |

### P2 否定式验收断言

| 编号 | 否定式断言（必须成立） | 删掉它会退回什么行为 |
| --- | --- | --- |
| P2-A1 | 执行 1 次 `write`（含长内容）与 1 次 `edit` 后，对应会话 JSONL 中**不存在** `content`/`edits` 的原文；只有 `path` + `sha256` + `bytes` + `lineCount`/行范围引用，且 hash 与执行时一致 | 会退回 `write.content` / `edit.edits` 全量写入 JSONL 的第二套内容副本（盘点 236 次 write、70 次 edit） |
| P2-A2 | 执行返回超过 256 KiB 的 `read` 与超过 256 KiB 的 `bash` 输出：JSONL 中持久化的结果不超过 256 KiB，带 `truncated:true` 与 `totalBytes`/`sha256`；`bash` 命令超过 64 KiB 同样被截断并带哈希；`bash` 命令/输出与 `read` 内容超过 30 天后均 TTL 化为 hash/bytes 标记 | 会退回 `read` 775,590 字符 / `bash` 509,980 字符无上限撑大 JSONL 的行为，或 bash 命令文本不受 TTL/上限约束导致内容/凭据长期留存 |
| P2-A3 | 对 31 天前的会话执行清扫后，旧 `read` 结果与旧 `bash` 命令/输出正文被替换为 `ttl-expired` 标记（保留结构/hash/bytes）；30 天内的内容仍保留；已是引用化/TTL 化的条目不被重复改写 | 会退回内容永久堆积、旧会话文件一直保留正文，或每次启动重复重写 JSONL 的行为 |
| P2-A4 | 对含旧 `write/edit` 正文、旧 `read/bash`、旧 `approval_required/approval_resolved` 的历史 JSONL 执行迁移：旧正文被引用化/按 TTL 剥离、旧审批 custom entry 被移除；未知 entry/不可解析行保留且不抛异常；文件被占用时返回失败清单写 error-store、不破坏原文件（原子重写/就地 fallback 生效），下次启动重试；打开会话前 await 路径锁但失败不阻塞打开、与 live Pi 写入竞态不覆盖新行 | 会退回 35 MB 历史内容重复留存、旧审批残留永久污染会话、迁移损坏会话文件或覆盖 Pi 新写入行 |
| P2-A5 | `ToolDefinition.annotations` 与 `DEFAULT_TOOL_DESCRIPTORS`/`externalToolDescriptors` 一一对应且方向一致（read/ls/grep/find/memory_search 标 `readOnlyHint:true`，其中 ls/grep/find 的 annotations 落在 `packages/agent-host/src/workspace-search-tools.ts`；delete/memory_forget `destructiveHint:true`，外部写/openWorld 工具 `openWorldHint:true`）；Main 决策仍只读描述符，不因 annotations 改变决策 | 会退回新增工具漏标风险，或把提示性 annotations 误当权限决策依据的双重标准 |
| P2-A6 | 未知/被阻断、未进入工具 `execute` 的调用触发 `tool_execution_end` 时：Main 收到并写入 1 条 `tool.local.unaccounted` 元数据审计；已知工具正常错误只写原有 `tool.local.failed`，不重复记 `unaccounted`；`tool_call`/`tool_result` 未注册为审批闸门 | 会退回被阻断/未知调用完全无审计的盲区，或退回在 Pi extension 里另起审批闸门的两套机制 |
| P2-A7 | 重开含引用化 `write`/`edit` **以及 TTL 化 `bash` 命令、超限截断 `read` 结果**的历史会话：构建消息投影/`session-catalog`/`pi-timeline`/`ToolCard` **不报错、不空白/坏 JSON**，write/edit 工具卡显示引用摘要（path+hash+bytes/行范围+已引用化提示），TTL bash 卡显示已过 TTL 占位与 hash/长度，截断 read 卡显示 truncation/totalBytes/sha256；发起下一轮对话 provider 请求不因历史参数缺 content/edits/command 或截断结果失败；compaction/branch summary 输入看不到旧正文但生成不报错；`context` hook 对历史占位补 note/合成 command 表单占位且不改变权限/当轮工具结果 | 会退回引用化后会话无法重开/续聊、工具卡空白、或 compaction/branch 崩溃；也会误以为恢复后的模型还保留旧正文 |

## 8. 明确不在本次范围（YAGNI）

1. 不做任何代码、配置、测试或依赖变更；本 PR 只新增并评审本设计文档。
2. 不引入新的 OS 沙箱（AppContainer/Docker/WSL/远程 VM），沿用宿主 Git Bash + Job Object 进程树兜底；不把宿主执行描述为操作系统沙箱。
3. 不做云端审计上传、集中审计、跨设备信任目录同步或审计加密方案升级。
4. 不做业务工作流人工步骤（`workflow.approval`）与渲染层 `requestExportReport`/tender-radar `ConfirmModal`/设置页 `window.confirm` 的审批 UI 重写；它们保持各自业务确认语义（workflow tool step 不属此例外，归 P0b；`requestExportReport` 在 P0b 仅把批准后的保存框/执行迁入共享 `connector-action-executor`，审批 UI 仍由 Gate 承载，见 §3.1）。
5. 不启用 codemode/MCP/网络域扩展；不给通用智能体新增外部工具或网络白名单。
6. 不重做 Pi 会话压缩（compaction）/分支摘要格式；不改会话 JSONL session version 3 结构；不做内容端到端加密。
7. 不实现审计归档库浏览 UI、自由文本全文搜索、日期范围筛选或归档删除策略；当前代码也没有 archive 查询入口；本次只修「导出按当前筛选」并保留现有审计页 3 个筛选与分页（存量主库 `tool.read` ontology query 脱敏已纳入 P1 迁移 §4.3，不在此 YAGNI）。
8. 不实现旧历史会话的逆向恢复工具（备份恢复只覆盖写操作与 `report.export` 覆盖备份 7 天，不恢复被 TTL 剥离的旧工具输出）；不新增会话导出入口。
9. 不调整模型路由、供应商、更新通道或平台登录流程。
10. 已知风险接受：归档库 `archive/audit-archive-YYYY-MM.db` 没有自动清理/上限策略，会随月度持续累积；本 spec 不做归档清理，后续如遇磁盘体量问题单独立项。
10b. 已知隐私残留接受：旧归档库 `archive/audit-archive-*.db` 中的历史 `proposal.created` 行不重写（保持原样），最多 512 字符 payload 片段会留在旧归档中；旧归档中的存量 `tool.read`（ontology query 文本）同样不重写（主库存量在 P1 迁移中改写，旧归档不自动改写）；本 spec 不自动改写旧归档行，如后续需要清理，由 owner 另开一次性离线脱敏工具处理（不在本次范围；与 §4.3 归档追加列策略一致）。
11. 专用智能体与外部工具的逐 profile 迁移（含 `report.export` 保存路径二次授权、tender-radar 读/写、knowledge-qa 缓存）是 P0b 独立新 spec，不在本文档实施范围；本文档只固化其动作契约与迁移不变量。明确：P0 期 `document.read` 对高危/信任目录仍拒绝（保持旧 `workspace/input/scratch` 限制），P0b 接入统一引擎后才改为高危二次确认/信任目录放行，不得在 P0 验收中误判其已覆盖。
