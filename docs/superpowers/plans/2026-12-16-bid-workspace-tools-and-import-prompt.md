# 标书写作工作区路径/列目录/初始提示系统修复（计划 v2，item 275）

现象（owner 真机）：导入「浙江科佳…淳安县中小学直饮水机采购项目」到标书写作（项目 `calm-brook-ns3`，雷达附件为空，`input/` 只有 `来源-招标雷达.md` + `manifest.md`）后，助手初始：
- `read input` → `EISDIR: illegal operation on a directory, read`；助手没有列目录工具，开始猜 `input/requirements.json`/`补充需求.md`/`招标文件.md` 全 ENOENT；
- 相对路径 `edit project.json` / `write input/requirements.json` 被解析到 `C:\Users\YDJ\Desktop\SparkiiDesktop-Pi\apps\desktop\...` 并报「不在工作区内」；
- 随后模型改用绝对路径重试成功（大纲/requirements/9 章节实际写入，不是谎报，但工具卡失败与最终话术观感矛盾）。
owner：几乎所有商机导入初始都读文件报错，要求系统级修复。

## 1. 根因（只读调研已证实，详见 work-specs/2026-12-16-bid-import-read-investigation.md）

1. **相对路径基准不一致（确定性缺陷）**：`read/delete/move/document.read/workspace IPC` 均以项目 workspaceRoot 为基准（read 在 `withWorkspaceGuard` 提前把相对路径改写成绝对路径）；但 Pi 原生 `edit`/`write` 在 `coding-tools.ts` 虽按 workspaceRoot 构造，却被 Pi `edit.js/write.js` 的 `resolveToCwd(path, ctx?.cwd || cwd)` 用 session `ctx.cwd` 覆盖。真实 Pi session 的 `cwd` 来自 `utility-entry.ts` 未传 cwd → `pi-sdk-runtime.ts` fallback 到 Electron 进程 cwd `apps/desktop`（JSONL 头 `cwd=apps/desktop`），而 `sessions.db` 的 `workspace_path` 是正确的；`saddle` 有 workspaceRoot 但 Pi session cwd 没绑到工作区。结果相对 edit/write 先解析到 apps/desktop 再被 guardPath 拒绝；read 相对路径正常。
   - 测试漏因：`coding-tools.test.ts` `toolCtx` 没传 `cwd`（走 fallback workspaceRoot），真实 session 的 ctx.cwd 是 apps/desktop；集成测试把 cwd 与 workspaceRoot 设成同一目录。
   - 附带：Pi resource loader 用错误 cwd 加载了仓库根 `AGENTS.md`/`apps/desktop/docs` 进每次标书会话上下文（噪音）；guard 拒绝未进 audit/日志（只 Session JSONL/UI 可见）。
2. **无安全列目录能力 + 提示/技能假设有招标文件**：bid-writing manifest 只有 `read,write,edit,delete,move,document.read,knowledge.search,report.export`（无 `ls/find/grep/bash`）；`read` 对目录 EISDIR；初始 prompt 固定让读「input/ 下的资料清单与补充需求」（没点名 `input/manifest.md`），`system.md`/`requirements_extract`/`outline` 无条件假定 input 有招标文件/`requirements.md`；无附件商机实际只有 `来源-招标雷达.md`+`manifest.md`，模型只能猜固定文件名。9 个同类导入会话 9/9 有工具失败、8/9 有 EISDIR、6/9 猜名 ENOENT，属系统性。
3. **失败与话术一致性**：工具失败已 `isError=true` 回传模型（模型 thinking 知道）、随后绝对路径重试成功、磁盘状态属实；但系统提示/技能没固化「工具失败不得声称完成/重试成功要说明」，UI 未标识“失败后同轮重试成功”，观感矛盾。guard 本地拒绝无审计记录可观测性缺口。

## 2. 设计（系统级，不补丁）

### A. 统一工作区路径基准（agent-host 全部工具以 workspaceRoot 为唯一基准）
1. 新增统一解析入口（如 `resolveWorkspacePath(workspaceRoot, rawPath)`）：相对路径一律基于 workspaceRoot 解析 → 规范化/越界/保留目录（`.sparkii` 等）/符号链接/reparse 点校验 → 以**绝对 canonical 路径**传给 Pi 原生工具；`edit`/`write` 与 `read` 一样在包装层先 guard 并改写 `params.path` 为绝对路径（不再把相对路径交给 Pi 的 `ctx.cwd` 解析）；`delete/move/ls/find/grep/document.read/workspace IPC` 复用同一入口并测试一致。
2. 双保险：构造 Pi 工具/会话时把传给工具的 `ctx.cwd` 覆盖/绑定为 `workspaceRoot`（若 SDK 允许）；并尽量让 Pi session 创建/切换时 cwd=项目 workspaceRoot（`utility-entry`/`pi-sdk-runtime`/saddle 传递 workspaceRoot；若进程池共用进程切换会话需确保每 session/工具不依赖 fallback cwd）；避免错误 cwd 把仓库 AGENTS.md/apps docs 载入项目上下文。
3. guard 报错可操作：包含原始相对路径、解析基准/结果、当前工作区根和建议（用相对工作区根路径或绝对路径）；`read` 目标是目录时给可操作提示（“目标是目录，请用 ls 列出该目录”）。本地 guard 拒绝写入 audit/日志（sessionId、toolName、原始/解析路径、workspaceRoot、拒绝码；不记正文/敏感内容）。
4. 保留既有工作区外写禁止/读边界、`.sparkii` 保护、审批/安全策略不变。

### B. 安全列目录能力 + 初始提示按实际资料生成
1. 在 bid-writing 启用 `ls`（可同时 `find`，按需；至少 `ls` 复用 `workspace-search-tools.ts` 现有实现，工作区边界/保留目录过滤/不列 `.sparkii`）；同步 `manifest.yaml`/`agent/tools.yaml`/`agent/capabilities.ts`；补 `ctx.cwd != workspaceRoot` 下相对 `.`/`input` 列工作区、越界/符号链接/保留目录拒绝测试。
2. 首条写作 prompt（`surface/index.tsx` 模板）在生成前/发送时注入**实际工作区文件清单**（`workspaceList` 或主进程只读目录列举，相对 workspace 根：project.json、input/manifest.md、input/来源-招标雷达.md、output/...）并区分场景：
   - 无附件/无正式招标文件：明确告知 `input/` 只有清单与来源文件、无正式招标文件/补充需求；不得假定/读取不存在的招标文件/requirements 文件；可基于公告元信息出大纲草稿，只把有出处条目写 requirements.json（无依据评分/资格/废标/格式不得编造，标待确认）；
   - 有附件/已解析：列出实际原件与解析 `.md`；`input/requirements.md` 仅在存在时引用；
   - 新建向导/legacy 路径同一规则（不引用不存在的文件；不引导 `read input` 目录）。
3. 系统提示 `system.md` 与技能 `requirements_extract`/`outline` 同步：步骤 0 先 `ls`/读 `input/manifest.md` 或实际清单，不猜固定文件名；无正式招标文件时明确草稿/待确认口径，不编造；有文件优先读解析文本/`document.read` 原件。
4. 工具失败与最终回复一致：系统提示/技能明确规则：工具返回 `isError`/拒绝/ENOENT/EISDIR 时不得声称该操作完成；先读错误、用 ls/正确路径修正重试；最终只报告真实成功结果并简要说明中途失败重试。工具错误结构化/可操作；可选 UI 时间线标识“失败后同轮重试成功”（非必须）。

### C. 测试矩阵（含否定式：删修复会退回旧行为）
1. **相对路径基准**（真实 `ctx.cwd=apps/desktop` 或 anchor 目录，`workspaceRoot=项目工作区`）：`read/write/edit/delete/move/ls/find/grep/document.read` 对 `project.json`/`input/...`/`output/...` 相对路径全部成功解析到 workspaceRoot；现有 `coding-tools.test` 补 `ctx.cwd` 用例（先在旧代码红）；真实 AgentSession/Pi 集成（tool-registry/pi-sdk-host）cwd 与 workspaceRoot 分离场景；不出现 `apps/desktop` 路径；错误错误不再发生。
2. **越界/安全**：相对 `../`、工作区外绝对路径、`.sparkii`、符号链接/重解析点、目录 read；拒绝并给可操作错误，审计/日志有 denied 记录（sessionId/tool/path/workspaceRoot），不泄露外部内容；guard 拒绝可观测。
3. **ls/列目录**：bid-writing 工具表含 ls；`ls input` 返回实际文件；不列 `.sparkii`；符号链接越界拒绝；`read input` 改为可操作错误提示用 ls。
4. **初始 prompt/技能/无附件导入**：雷达无附件（`calm-brook-ns3` 同类）首条 prompt 列实际 manifest/来源文件、明示无正式招标文件、不引用不存在文件；有附件（PDF/DOCX/扫描）列出实际原件+解析 .md；新建向导填/未填补充需求；legacy handoff/重开项目；技能/系统提示契约断言（先 ls/读 manifest，不猜固定名，不禁止不编造，工具失败不得声称完成）。端到端/模拟首轮模型按新 prompt 不再读目录/猜文件，requirements 只含有出处条目。
5. **工具失败话术**：模拟首次路径失败后重试成功/最终失败；提示契约与工具结果 `isError` 透传；最终回复不声称失败操作已完成（如测试可驱动）。
6. **会话 cwd/上下文**：Pi session JSONL 头 cwd=workspaceRoot（或工具不依赖）；不再把仓库根 AGENTS.md/apps docs 载入项目会话（如可安全验证）；多 workspace/切换/重启。
7. 既有回归：document-read/replace/import/workspace guard/security/approval 测试保留；`pnpm -r typecheck` + 目标 vitest + CI 绿。
8. 真机回归（隔离数据/工作区副本，不改 owner 原项目）：无附件雷达导入/新建项目打开首轮不再出现 EISDIR/ENOENT/不在工作区内；相对路径 edit/write 成功；prompt 菜单/要求清单正确；`calm-brook-ns3` 原项目不修改（可复制到临时验证）。

## 3. 涉及文件（预期）
- `packages/agent-host/src/{coding-tools.ts,tool-registry.ts,workspace-tools.ts,workspace-search-tools.ts,pi-sdk-runtime.ts,pi-runtime-transport.ts?}`、`apps/desktop/electron/main/{ipc.ts,agent-*}`（saddle/utility-entry 传 cwd/workspaceRoot、audit/log guard、workspace list）
- `apps/desktop/agents/bid-writing/{manifest.yaml,agent/tools.yaml,agent/capabilities.ts,agent/prompts/system.md,agent/skills/requirements_extract/SKILL.md,agent/skills/outline/SKILL.md}`
- `apps/desktop/agents/bid-writing/surface/index.tsx`（首条 prompt 实际文件清单/分支）、`shared/bid-project/tender-handoff.ts`/`material-import.ts`（清单数据/无附件标识）
- 测试：agent-host coding-tools/tool-registry/workspace-tools/workspace-search-tools/pi-sdk-host、bid-writing prompt/skill/material-import/tender-handoff、ipc/安全审计等。
- 落库 `docs/superpowers/plans/2026-12-16-bid-workspace-tools-and-import-prompt.md`。

## 4. 架构评审记录
- 2026-12-16 首轮：**PASS with required edits**（3 项必改已并入下方 v2；完整评审 `2026-12-16-bid-workspace-tools-arch-review-result.md`）。调研统计校准：9 个同类会话 8/9 有工具失败、7/9 EISDIR、8/9 ENOENT、4/9 不在工作区内（calm-brook 6 错：EISDIR 1/ENOENT 3/越界 2）；结论不变。

## 5. 计划 v2 修订（评审必改已定死）

### A 统一路径基准（主修复）+ 会话 cwd 安全机制
- **主修复**：`packages/agent-host` 的 `coding-tools.ts` / `tool-registry.ts` 包装层实现统一 `resolveWorkspacePath(workspaceRoot, rawPath)`（复用 `resolveGuardedReadPath`/canonical/保留目录/trust anchor/hardlink/非链接检查与 `isPathInside`），对 `edit`/`write` 等全部工具先把相对路径按 workspaceRoot 解析为**绝对 canonical 路径**再传给 Pi 原生工具（不再让 Pi 用 `ctx.cwd`）；保留 `withToolCallScope`、`edit.readFile`/`write mkdir` 的 Main 读取/写入授权顺序、`skillsDir` 只读例外、`delete/move` 的 `rejectReservedDescendants` 递归保留目录检查。范围：`read/write/edit/delete/move/ls(/find/grep 按需)` 统一；`document.read`/workspace IPC 保持 main 侧 workspaceRoot 基准，补同语义 parity 回归（或抽共享纯函数，不让 main 反向依赖工具包装内部）。
- **会话 cwd 确定方案（不绑用户可写 workspaceRoot）**：给 Pi runtime 一个**受控稳定 anchor cwd**（per-host/session 存在的目录，不是仓库 `apps/desktop`），并显式关闭自动 context 文件加载（`resourceLoaderOptions: { noContextFiles: true }` 或 `agentsFilesOverride` 返空），保留 profile `additionalSkillPaths`/saddle systemPrompt；`systemPromptOptions.cwd` 继续由 `skill-prompt.ts` 显示 workspaceRoot。工具不依赖 `ctx.cwd` 是唯一必需保证；旧会话 JSONL `cwd=apps/desktop` 的 `switchSession` 也必须不加载仓库 AGENTS/.pi（自 noContextFiles/隔离生效）。**不要**仅为让 JSONL cwd=workspaceRoot 去重建 runtime 或把用户可写项目根当 cwd（会引入 AGENTS.md/.pi 注入风险）；如实现中仍保留 session cwd 绑定，须按评审要求处理槽位复用/旧 JSONL/relocation + context 隔离并写清。
- **错误/观测**：guard 错误返回带结构化 code（如 `OUTSIDE_WORKSPACE`/`PLATFORM_RESERVED`/`DIRECTORY`）+ 可操作中文（原始路径、解析基准/结果、workspaceRoot、建议动作）；`read` 目录在 guard 层 stat 判定返回可操作错误（用 ls）；保留 `isError=true`。
- **本地拒绝/失败审计通道（跨进程）**：新增 utility->main 结构化运行时消息（如 `toolDenied`/`toolFailed` envelope/RPC，复用现有 event 通道），由 main 写 `rt.audit.append`（decision denied/failed；字段 `sessionId/toolName/rawPath/resolvedPath(或工作区相对)/workspaceRoot/code/ruleId`）与结构化 logger；不记正文/密钥/外部文件内容；对 Main 已 allowed/executed 后本地 EISDIR/ENOENT 等失败要记录可区分的 failed 事件（不让审计只显示成功）；覆盖 guardPath/workspace-tools/withWorkspaceGuard 等全部本地拒绝点。

### B 列目录 + 实际文件清单 + 无附件口径
- bid-writing 工具表启用 **`ls`**（先只开 ls，find/grep 非必须），同步 `manifest.yaml`/`agent/tools.yaml`/`agent/capabilities.ts`/`security/roles.yaml`/`surface/tool-labels.ts` 中文标签/`apps/desktop/test/bid-writing-profile.test.ts` 工具数组断言；复用 `workspace-search-tools.ts` 实现（工作区边界/符号链接/保留目录/不列 `.sparkii`）。
- **首条 prompt 实际清单注入**：在唯一首条发送点 `confirmStartWriting`（`surface/index.tsx:2298-2346`）发送前调 `workspaceList` 获取 `.`、`input/`（可选 `output/manuscript`）实际条目，过滤 `.sparkii`/隐藏 `.index`/临时项，限条数/字符长度，用工作区**相对路径**写入 prompt（不写绝对路径/home 路径）；`workspaceList` 失败/不可用时降级固定文案：「发送前无清单，请先用 `ls` 查看 `input/`，不要猜文件名」，不报错不编造。分支按**实际 input 文件**判断（不使用 `setupMaterials`/manifest 作为唯一真相）：
  * 无正式招标文件（只有 `manifest.md`/`来源-招标雷达.md` 等）：明确告知无正式招标文件/补充需求；可基于公告元信息生成大纲草稿并写 `input/requirements.json`，但 `items` 只能来自实际存在的 `来源-招标雷达.md` 可核对信息（`quote`/`source.file` 指向实际文件），缺失内容 `note` 写「待正式招标文件确认」；不得引用不存在的 `招标文件.md/requirements.md/补充需求.md`；不得编造评分/资格/废标/格式；
  * 有附件/解析：列出实际原件与同名 `.md`；`input/requirements.md` 仅存在时引用；
  * 新建向导/雷达导入/legacy handoff/重开项目走同一逻辑；同步更新现有 surface mock 与断言（`bid-writing-surface.test.tsx:78-92,390-412` 等）。
- **系统提示/技能同步**：`system.md:5,13,23` 条件化；`requirements_extract/SKILL.md` 步骤 0 先 `ls`/读 `input/manifest.md`/实际清单，不猜固定文件名，文件不存在跳过/标注；`outline/SKILL.md` 无正式招标文件时大纲标「按公告/品类常规草稿，待招标文件确认」；`requirement_check/SKILL.md:11` 区分 requirements.json 不存在（无资料场景）不硬生成假清单；`chapter_draft/SKILL.md:25,28` 引用不暗示固定文件必有；保留「不编造」硬约束与既有技能断言（`bid-writing-requirements.test.tsx:413`）。
- **平台侧无需改动**：无附件雷达导入是正常产品场景（已有空附件不是失败）。

### C 失败话术一致 + 测试矩阵补齐
- 系统提示/技能固化：工具返回 `isError`/拒绝/ENOENT/EISDIR 时不得声称该操作已完成；先读错误、用 `ls`/正确路径重试；最终只报告真实成功结果，中途失败重试成功要简要说明。UI「失败后同轮重试成功」标识可选不阻塞；不得把真实 LLM 不谎报作为唯一自动测试，改测：工具错误 `isError=true`/结构化 code 透传 JSONL/模型；提示/技能文本契约断言；可选脚本化假模型回放。
- **测试矩阵**（每项带否定式：删修复会退回失败；PR 证据需有旧代码先红基线）：
  1) `ctx.cwd=anchor/apps/desktop` 且 `workspaceRoot=项目`：`read/write/edit/delete/move/ls(/find/grep)` 相对 `project.json`/`input`/`output` 全成功；`coding-tools.test.ts` 补 ctx.cwd 用例（旧代码必红）；真实 `pi-sdk-host-tools` 集成 `createPiSdkSessionHost({cwd: anchor})`+`configureSaddle({cwd: anchor, workspaceRoot: ws})`；覆盖旧 JSONL 头 cwd=apps/desktop 的 `switchSession`、同一槽位先后用于两个不同 workspace、relocation/configure_session；错误 ctx.cwd 下 ls 相对 `.`/`input` 仍列工作区；general agent 同源回归。
  2) 安全边界：相对 `../`、工作区外绝对路径、`.sparkii`、符号链接/junction/reparse/hardlink、`delete/move` 含嵌套 `.sparkii` 目录拒绝、skill 根文件在 workspace 不存在仍可读（skillsDir 例外保留）；错误含 code/workspaceRoot/建议；Main 已 allowed 后本地失败审计/日志可区分（fake audit/logger 测试：拒绝写入、字段完整、无正文/敏感）。
  3) ls/目录：bid-writing 工具表含 ls + profile 测试/标签/roles 同步；`ls input` 返回实际文件、不列 `.sparkii`；越界/符号链接拒绝；`read input` 返回可操作目录错误提示用 ls（不再裸 EISDIR）。
  4) prompt/技能：无附件（calm-brook 同类，空 input + manifest/来源）、有 PDF/DOCX/扫描解析 .md、新建向导填/未填 setupReq、legacy/重开项目；断言 prompt 含实际相对文件、不含不存在的固定文件名、无附件明确「无正式招标文件」口径；`workspaceList` 失败降级文案；requirements 仅含实际有出处条目+note 待确认；技能契约断言（先 ls/manifest、不猜名、不编造、失败不声称完成）；更新现有 mocks/profile 断言。
  5) 审计/可观测：guard 前置拒绝与 allowed 后本地失败均产生结构化审计/日志（sessionId/tool/raw/resolved/workspaceRoot/code），不记正文；必要时记录 `action.failed` 与 allowed/executed 区分。
  6) 真机回归（隔离临时数据/工作区副本，不改 owner 项目/data）：无附件雷达导入/新建项目首轮 0 EISDIR/ENOENT/不在工作区，相对 edit/write 成功，有附件路径正常；记录日志/审计/截图。
- 校验：`pnpm -r typecheck`；`pnpm --filter @sparkii/agent-host test`、desktop 相关套件分批（≤4 suite/批）；CI 绿。
