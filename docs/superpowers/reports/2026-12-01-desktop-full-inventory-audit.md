# SparkiiDesktop 全功能盘点与隐藏 UI/UX、性能问题审计

日期：2026-12-01  
范围：当前 worktree 的 Electron 主进程、React 平台壳、共享 UI、六个智能体 surface。  
方法：只读静态抽样，以 Glob/Grep/Read 核对入口、交互、状态与持久化路径；未启动 dev server 或 Electron，未修改代码。问题级别：P0 阻断，P1 明显影响体验，P2 粗糙，P3 打磨。已知「标书打开慢」「测试连接使用已保存配置」「agent-host 测试环境性红」「六份 tokens.json 死配置」不重复报告。

> 状态复核（2026-12-01，合入 main 时补）：本报告的证据基于基线 `61761d4`。后续提交已消化两条：
>
> - **P0-1 已修复**：`354e7e2`（导入即解析并接入 `document.read`）之后，标书向导不再把 PDF/Word 写成占位文本。
> - **P1-14 部分过期**：`4c926a3`（PR #83 token v2）把标书 / 采购表面改为读全局语义变量，硬编码浅色已消除；深色下仍需实测截图。
>
> 其余条目派修复前要按当前 main 重新核对 `file:line`，不要把本报告当已确认清单使用。

## 1. 功能盘点总表

数据根目录默认是 `%LOCALAPPDATA%/SparkiiDesktop/data/<userId>/`（`apps/desktop/electron/main/paths.ts:4-15`）。其中设置写入 `settings.json`，凭据进入 keyring；会话、审计、报错、记忆分别使用 `sessions.db`、`audit.db`、`errors.db`、`memory.db`（`apps/desktop/electron/main/settings.ts:102-129`，`apps/desktop/electron/main/runtime.ts:238-269`）。下文简称“用户数据目录”。

### 1.1 平台层（24 个模块）

| 编号 | 功能与入口 | 主要交互 | 数据落点 | 入口文件 | 一句话状态 |
|---|---|---|---|---|---|
| P01 | 启动首页 / 智能体门户 | 展示问候、智能体卡片、运行状态并进入智能体 | 智能体目录来自 manifest；运行态来自 runtime pool | `apps/desktop/src/platform/HomeView.tsx:14-52` | 可用，但“最近会话”只是提示占位。 |
| P02 | 首页待办审批 | 展示待确认事项、风险与倒计时，点击进入审批中心 | 审批由 ApprovalGate/audit.db 持久化 | `apps/desktop/src/platform/HomeView.tsx:20-35` | 有入口，点击具体事项只到统一审批页。 |
| P03 | 顶栏、窗口控制与主题 | 首页/审批/账号/报错/设置入口，最小化、最大化、关闭，明暗主题 | 主题存 renderer localStorage `sparkii-theme` | `packages/ui/src/patterns/Shell.tsx:244-337` | 壳层完整；账号抽屉含未接线按钮。 |
| P04 | 智能体导航与新会话 | 左栏选择智能体并建立草稿会话 | 草稿在 renderer；首次运行后写 sessions.db | `packages/ui/src/patterns/Shell.tsx:227-230,284-288` | 六个已安装智能体统一入口。 |
| P05 | 侧栏会话历史 | 按智能体分组、搜索、展开、归档、置顶、重命名、拖拽、停止、释放、删除 | sessions.db；标书项目名另读工作区 project.json | `packages/ui/src/patterns/SessionList.tsx:195-289` | 管理功能较全，但删除缺确认且展开后无虚拟化。 |
| P06 | 聊天消息流与详略档 | 用户/助手消息、思考、Markdown、工具卡、生命周期卡；minimal/standard/debug | Pi 会话 JSONL + sessions.db 元数据 | `apps/desktop/src/surface/standard-chat.tsx:698-808` | 主路径完整，长会话渲染成本偏高。 |
| P07 | Composer 附件与工作区 | 多文件、图片预览、附件移除、自动/用户工作区选择与打开 | 附件路径随 prompt；文件留在原路径或工作区 | `packages/ui/src/patterns/ChatComposer.tsx:199-273,326-416` | 功能完整，失败发送会清掉本地输入。 |
| P08 | 模型、思考强度、权限与上下文 | 会话级模型/思考强度切换、权限模式、token 用量与压缩状态 | sessions.db；全局默认在 settings.json | `apps/desktop/src/surface/standard-chat.tsx:415-476,669-696,835-863` | 已接入统一 Composer。 |
| P09 | 引导/追加队列与停止草稿 | 编辑、删除、排序、队列互转、恢复停止时草稿 | 主进程会话运行态；停止草稿为 renderer 状态 | `apps/desktop/src/surface/standard-chat.tsx:106-241,632-667,810-827` | 交互丰富，草稿不跨重载保存。 |
| P10 | `/` 技能选择与技能 chip | 技能过滤、键盘选择、插入、移除；时间线显示技能 chip | 技能来自当前智能体技能目录 | `packages/ui/src/patterns/ChatComposer.tsx:137-197,276-324` | 通用智能体可用，知识问答显式关闭。 |
| P11 | 例行/高风险审批与审批中心 | 内联卡、右侧抽屉、高风险二次确认、允许/拒绝 | ApprovalGate + audit.db | `apps/desktop/src/App.tsx:647-653,724-729` | 三类入口均已接线。 |
| P12 | 运行中心与文档解析占用 | 查看容量、运行/排队、停止/释放、取消排队和解析加载 | runtime pool 与 document parse supervisor | `packages/ui/src/patterns/Shell.tsx:337-350` | 状态栏和右抽屉均已接入。 |
| P13 | 报错中心与 toast | 未读角标、toast、全部已读、单删、清空 | errors.db | `packages/ui/src/patterns/ErrorCenter.tsx:84-209` | 可见性较好，持久化失败被静默忽略。 |
| P14 | 审计时间线/表格与导出 | 已执行/未执行筛选、时间线/表格切换、JSONL 导出 | audit.db；导出为本地文件 | `apps/desktop/src/audit/AuditView.tsx:25-99` | 基本可用，缺智能体/事件筛选和分页。 |
| P15 | 设置：大模型连接 | 服务商、自定义端点/API、Key、模型拉取、默认模型、思考强度、任务路由、测试连接 | settings.json；Key 在 keyring | `apps/desktop/src/shell/SettingsView.tsx:470-585` | 主配置齐全，IPC 异常处理有缺口。 |
| P16 | 设置：知识库 | SparkiiRAG/SparkiiOnto 地址、凭据、阈值、权重、智能体默认绑定、能力探测 | settings.json + keyring；数据集在远端服务 | `apps/desktop/src/shell/SettingsKnowledgePane.tsx:185-250` | 双后端与校验提示较完整。 |
| P17 | 设置：记忆 | 用户/智能体/项目记忆增删改、置顶、搜索、候选确认、项目归档、索引重建/修复 | memory.db、memory-settings.json、项目记忆文件 | `apps/desktop/src/shell/SettingsMemoryPane.tsx:42-180` | 管理面完整。 |
| P18 | 设置：文档解析 | 空闲释放、常驻、重载、模块下载/离线导入、状态查看 | document parse 设置与运行时模块目录 | `apps/desktop/src/shell/SettingsDocumentParsePane.tsx:49-200` | 基础解析和可选模块入口已具备。 |
| P19 | 设置：智能体与运行/诊断 | 并发上限、排队、聊天详略档、日志级别、查看最近日志 | settings.json；日志为 sparkii.log.jsonl | `apps/desktop/src/shell/SettingsView.tsx:601-679` | 可用，日志只在 renderer 截最后 100 行。 |
| P20 | 设置：技能 | 通用智能体用户技能/技能包导入、覆盖、卸载、打开目录 | 通用智能体用户技能库目录 | `apps/desktop/src/shell/SettingsSkillsPane.tsx:44-170` | 已接线且有导入预览/确认。 |
| P21 | 设置：外部服务 | 招标雷达 Mock/Live、地址、兑换凭据、超时、清凭据 | external-services/radar.json + keyring | `apps/desktop/src/shell/SettingsExternalServicesPane.tsx:31-207` | 当前仅招标雷达一个服务。 |
| P22 | 设置：外观 | 浅色/深色切换并持久化 | localStorage `sparkii-theme` | `apps/desktop/src/shell/SettingsAppearancePane.tsx:5-36` | 全局切换有效，但部分自定义 surface 未适配。 |
| P23 | 软件更新与状态栏更新入口 | 检查、下载、取消、安装、延后/跳过、更新源、本地记录、重置 installId | settings.json、更新状态/产物目录、audit.db | `apps/desktop/src/shell/SettingsUpdatePane.tsx:70-160` | 更新设置和对话框均存在。 |
| P24 | 关于 | 产品、公司、发布渠道、版本 | 品牌常量 + 主进程版本 | `apps/desktop/src/shell/SettingsView.tsx:711-720` | 只读信息完整。 |

### 1.2 六个智能体（28 个模块）

| 编号 | 智能体 / 功能 | 主要交互 | 数据落点 | 入口文件 | 一句话状态 |
|---|---|---|---|---|---|
| G01 | 通用智能体：对话与工作区工具 | 对话、附件、代码/文件工具卡、技能、队列、审批 | Pi JSONL、sessions.db、自动或用户工作区 | `apps/desktop/agents/general/surface/index.tsx:16-70` | 完整复用标准聊天 surface。 |
| G02 | 通用智能体：自动标题与内联审批 | 首条消息占位标题、模型生成标题、工具审批卡 | 标题在会话存储；审批写 audit.db | `apps/desktop/agents/general/surface/index.tsx:23-60` | 已接入。 |
| K01 | 企业知识问答：选库与检索对话 | 会话级数据集选择、提问、隐藏检索工具细节 | 选择暂存主进程 Map；数据集在 SparkiiRAG | `apps/desktop/agents/knowledge-qa/surface/index.tsx:31-138` | 可用，但选库状态不稳固。 |
| K02 | 企业知识问答：引用与原文 | 回答引用、拒答、打开知识库原文 | RAG 检索结果与远端文档 | `apps/desktop/agents/knowledge-qa/surface/index.tsx:139-173` | 引用气泡和原文入口已接入。 |
| C01 | 合同审核：选文件与启动流程 | 选择合同、模型/工作区、开始审核、新会话 | 输入路径和工作流状态写会话 | `apps/desktop/agents/contract-review/surface/index.tsx:461-468,528-594` | 任务流主入口完整。 |
| C02 | 合同审核：原文预览 | PDF/DOCX/TXT/图片预览、识别质量、缺失/错误/加载态 | 通过授权路径读取本地文件 | `apps/desktop/agents/contract-review/surface/index.tsx:596-645` | 状态展示较完整。 |
| C03 | 合同审核：风险复核 | 风险统计/筛选、单条/批量确认、忽略、升级、备注 | workflow_state 写会话时间线 | `apps/desktop/agents/contract-review/surface/index.tsx:647-737` | 核心复核功能完整。 |
| C04 | 合同审核：报告合并与导出 | 报告预览、合并意见、审批后导出 DOCX | 工作区报告路径 + audit.db | `apps/desktop/agents/contract-review/surface/index.tsx:739-825` | 已接审批导出。 |
| PR01 | 财务采购审核：材料准备 | 上传计划、库存、领用、成交、在途，配置范围和制度 | File 在 renderer 解析，prepared evaluation 写会话 | `apps/desktop/agents/procurement-review/surface/pack.tsx:159-201,267-500` | 上传流程可用；OA/U8 获取按钮均禁用。 |
| PR02 | 财务采购审核：分析 | 量/价/时/合规发现、计划对齐表、进度与缺数据提示 | 工作流结果和 evaluation 在会话条目 | `apps/desktop/agents/procurement-review/surface/workbench.tsx:186-327` | 分析与降级提示完整。 |
| PR03 | 财务采购审核：复核与导出 | 采纳/忽略/升级、高风险阻断、写入意见、DOCX 导出 | workflow_state、工作区报告、audit.db | `apps/desktop/agents/procurement-review/surface/workbench.tsx:226-249,329-357` | 主流程可用，导出异常反馈不足。 |
| T01 | 招标雷达：商机列表与筛选 | 团队/我的、KPI、品类/地区/匹配度/状态筛选、刷新、分页加载 | 团队数据在服务端；本地缓存 agent-data | `apps/desktop/agents/tender-radar/surface/index.tsx:168-239,295-320` | 有分页且超过 200 行启用表格虚拟化。 |
| T02 | 招标雷达：手动录入与本地快评 | 私有商机表单、附件、模型识别、联系人隔离、本地评分 | agent-data `personal/store.json`、附件与密封联系人 | `apps/desktop/agents/tender-radar/surface/index.tsx:503-560` | 私有数据链路完整。 |
| T03 | 招标雷达：详情与团队详评 | 原文、时间线、相似案例、生成/取消详评、反馈、认领/跟进 | 服务端 API；本地覆盖层在 agent-data | `apps/desktop/agents/tender-radar/surface/index.tsx:263-294,394-501` | 支持 SSE 断开后轮询。 |
| T04 | 招标雷达：个人批注与隐私开关 | 新增/编辑/删除批注、定位、旧版提示、私有内容入对话开关 | personal/store.json；隐私变更伴随会话隔离 | `apps/desktop/agents/tender-radar/surface/index.tsx:365-377,581-642` | 本地与团队边界设计较细。 |
| T05 | 招标雷达：附件、共享与导出 | 附件打开/下载、小文件缓存、私有共享团队、本地/团队简报导出 | 本地附件、agent-data 缓存、服务端上传/导出 | `apps/desktop/agents/tender-radar/surface/index.tsx:562-579,673-715` | 已接线。 |
| T06 | 招标雷达：情境对话 | 当前列表/详情快照、建议问题、隐私发送守卫、内联审批 | Pi 会话；短期视图快照在主进程 | `apps/desktop/agents/tender-radar/surface/index.tsx:624-642,731-764` | 对话功能丰富，但历史选择行为有冲突。 |
| T07 | 招标雷达：创建投标项目 | 从团队商机校验目标并携带上下文进入标书写作 | 新标书工作区与会话 | `apps/desktop/agents/tender-radar/surface/index.tsx:643-662` | 跨智能体入口已接入。 |
| T08 | 招标雷达：产业动态 | 动态 ticker、摘要与外链原文 | 服务端 news API | `apps/desktop/agents/tender-radar/surface/index.tsx:156-167,725-727,771` | 已接入。 |
| B01 | 标书写作：项目列表与新建向导 | 基本信息、项目资料、知识库三步创建，项目状态/进度卡片 | 工作区 project.json + sessions.db | `apps/desktop/agents/bid-writing/surface/index.tsx:900-966,1203-1277` | 可见流程完整，二进制资料导入存在阻断缺陷。 |
| B02 | 标书写作：准备阶段 | 补充甲方/截止日/编号/模板、资料与要求，确认后开始写作 | project.json、input/、项目索引 | `apps/desktop/agents/bid-writing/surface/index.tsx:798-898,1397-1444` | 明确区分准备和正式写作。 |
| B03 | 标书写作：大纲与全文 | 章节树、折叠、定位、全文只读渲染、逐章进入编辑 | project.json chapters + output/manuscript/ | `apps/desktop/agents/bid-writing/surface/index.tsx:377-385,1446-1462,1506-1523` | 主编辑视图已具备。 |
| B04 | 标书写作：章节保存与版本 | Markdown 编辑、保存前快照、差异去重、版本号 | output/versions/ + project.json | `apps/desktop/agents/bid-writing/surface/index.tsx:997-1016` | 有快照机制，但失败处理不真实。 |
| B05 | 标书写作：协作对话与 AI 补丁 | 项目内多会话、对话搜索、块级补丁三方合并与冲突提示 | Pi JSONL、output/manuscript、versions | `apps/desktop/agents/bid-writing/surface/index.tsx:1018-1080,1479-1503,1531-1550` | 领域协作功能完整。 |
| B06 | 标书写作：知识库与资料检索 | 项目级知识库绑定、多会话同步、项目资料搜索 | project.json、主进程选库 Map、项目索引 | `apps/desktop/agents/bid-writing/surface/index.tsx:725-766,1288-1324,1463-1478` | 两条资料通道均有 UI。 |
| B07 | 标书写作：工作区文件管理 | 懒加载文件树、拖拽导入、文本/图片/文档预览、复制路径、打开/搬迁工作区 | 项目工作区 input/output 等目录 | `apps/desktop/agents/bid-writing/surface/index.tsx:244-338,521-675,1326-1396` | 文件管理能力较完整。 |
| B08 | 标书写作：图表 | 从对话 JSON 生成图、编辑图源、重绘 PNG/draw.io | output/figures/ | `apps/desktop/agents/bid-writing/surface/index.tsx:1122-1188,1552-1567` | 已接入图形服务。 |
| B09 | 标书写作：Word 导出 | 汇总章节与图片并编译 DOCX | output/final/投标文件.docx | `apps/desktop/agents/bid-writing/surface/index.tsx:1095-1120,1324` | 已接线。 |

盘点合计：平台层 24 个、智能体层 28 个，共 **52 个用户可见功能模块**。

## 2. 问题清单

### P0（1 条）

#### P0-1 标书向导把 PDF/Word 等二进制资料替换成占位文本
- 证据：`apps/desktop/agents/bid-writing/surface/index.tsx:768-787` 对非文本文件只生成 `[二进制资料 …]`；`apps/desktop/agents/bid-writing/surface/index.tsx:935-946` 随后用 `workspaceWrite` 把这段文本写到保留原扩展名的 `input/<name>`。准备阶段同样如此：`apps/desktop/agents/bid-writing/surface/index.tsx:819-836`。
- 影响：项目里的 `.pdf/.docx` 已不是原始二进制，后续 document.read 无法解析真实招标资料，核心写作输入被阻断；用户看到“已添加”却不会察觉文件内容已替换。
- 建议：统一走 `workspaceWriteBytes` 保存原 bytes，只把占位文本写进单独的 manifest/索引；添加格式与内容校验及二进制资料回归测试。

### P1（18 条）

#### P1-1 启动时按智能体数量重复拉取全量会话并重复读项目文件
- 证据：`apps/desktop/src/App.tsx:395-413` 的 `refreshSessions(_agentId)` 忽略参数并调用全量 `listChatSessions(undefined)`，还会逐会话读 project.json；`apps/desktop/src/App.tsx:554-557` 对每个智能体各调用一次。
- 影响：六个智能体启动即产生六轮全量列表与重复工作区 IPC；项目多时会串行等待 `workspaceRead`，同时放大主进程和渲染进程负担。
- 建议：启动只刷新一次全量列表；单智能体操作传 profileId；project.json 名称批量/并发读取并跨刷新缓存。

#### P1-2 发送尚未成功就清空正文和附件，失败无法直接重试
- 证据：`packages/ui/src/patterns/ChatComposer.tsx:199-205` 调用 `onSend` 后立即清空；`apps/desktop/src/surface/standard-chat.tsx:607-620` 后续才异步处理 `{ok:false}` 或 Promise 拒绝，且只上报错误。
- 影响：网络、选库、权限或运行时失败会丢掉刚输入的长文本和附件选择，用户必须重新组织内容。
- 建议：让 `onSend` 返回可等待结果，仅成功后清理；失败保留草稿/附件并提供重试，或先做可靠的本地持久草稿。

#### P1-3 会话历史快照失败被静默伪装成空会话
- 证据：`apps/desktop/src/surface/use-agent-session.ts:53-60` 先清空 UI，`apps/desktop/src/surface/use-agent-session.ts:70-95` 读取失败只放开事件闸门，没有错误态、重试或保留旧内容。
- 影响：磁盘/IPC/解密异常时用户看到空白时间线，容易误判记录丢失；失败前缓冲的事件也不再回放。
- 建议：增加 loading/error/retry 三态，保留旧快照并上报错误；缓冲事件在失败恢复后仍应按序处理。

#### P1-4 流式聊天每拍全量重建，助手条目关联扫描为 O(n²)
- 证据：`apps/desktop/src/surface/standard-chat.tsx:62-90` 每条助手消息都向前/后扫描条目；`apps/desktop/src/surface/standard-chat.tsx:715-793` 每次 render 重建全部 timeline 和 Markdown 节点，消息列表 `apps/desktop/src/surface/standard-chat.tsx:800-802` 直接全量挂载。
- 影响：长会话中流式更新会反复扫描历史并重新渲染所有 ReactMarkdown，CPU 和 DOM 成本随历史增长，表现为输入/滚动卡顿。
- 建议：一次遍历预计算 custom 分组，memo 化历史消息与 Markdown，只更新流式尾条；长历史增加窗口化或分页。

#### P1-5 工具返回 falsy 结果会永久显示“运行中”
- 证据：`packages/ui/src/patterns/ToolCard.tsx:26-29` 用 `result ? 'ok' : 'running'` 判断完成；调用方实际以 `entry.result !== undefined` 判断完成（`apps/desktop/src/surface/standard-chat.tsx:756-757`）。
- 影响：合法返回 `false`、`0`、空字符串或 null 的工具已经完成，卡片却持续显示运行中，状态语义错误。
- 建议：统一使用 `result !== undefined`，并用 `isError`/awaitingApproval 决定最终状态。

#### P1-6 会话删除无确认、无失败反馈
- 证据：`packages/ui/src/patterns/SessionList.tsx:280-285` 右键“删除”直接执行；`apps/desktop/src/App.tsx:508-514` 没有确认和 catch，只有成功 Promise 分支。
- 影响：一次误点即可发起不可恢复删除；IPC 失败时列表和操作界面没有解释，用户也不知道真实状态。
- 建议：增加明确确认（显示智能体/会话名），等待主进程确认后更新列表，失败保留原状态并上报。

#### P1-7 审计一次取全量，加载失败与“无记录”不可区分
- 证据：`apps/desktop/src/audit/AuditView.tsx:25-37` 挂载即 `queryAudit({})`，无 limit/cursor/catch/loading；`apps/desktop/src/audit/AuditView.tsx:65-93` 对过滤结果直接全量 map，空数组统一显示“暂无审计记录”。
- 影响：企业长期运行后审计页内存、渲染和导出成本持续增长；查询失败会表现为空记录，损害审计可信度。
- 建议：主进程分页/时间窗查询，renderer 表格虚拟化；补齐加载、错误、重试状态，导出异步流式化。

#### P1-8 招标雷达忽略用户选中的历史会话
- 证据：surface 自己维护 `effectiveSessionId`（`apps/desktop/agents/tender-radar/surface/index.tsx:74-85`）；`ensureSession` 在没有它时总是 createSession（`apps/desktop/agents/tender-radar/surface/index.tsx:130-154`），且明确“不采用传入历史会话”（`apps/desktop/agents/tender-radar/surface/index.tsx:241-248`）。
- 影响：从侧栏打开任一雷达历史，详情对话仍可能显示旧会话或新建空会话，侧栏高亮与正文不一致，历史对话实际上不可可靠回访。
- 建议：隐私隔离应作用于选中的 session，而不是忽略它；若产品禁止历史回访，应隐藏这些历史入口并明确说明。

#### P1-9 知识问答选库状态在切换页面后丢失，UI 与主进程可能不一致
- 证据：选择仅存在组件内 `bySession`（`apps/desktop/agents/knowledge-qa/surface/index.tsx:34-36,123-138`），重新挂载后从全局默认解析（`apps/desktop/agents/knowledge-qa/surface/index.tsx:67-82,98`）；非 active surface 会卸载（`apps/desktop/src/App.tsx:170-184`）；主进程选择只是内存 Map（`apps/desktop/electron/main/ipc.ts:1114,3978-3990`）。
- 影响：切到别的智能体再回来，选择器可能显示全局默认，而后端仍是旧选择；下一次发送又会把显示出来的默认覆盖回去，可能查错知识库。
- 建议：提供 getSessionKnowledge 并从权威会话记录恢复；至少按 sessionId 持久化选择，重启后也要可恢复。

#### P1-10 标书流式停顿会反复整本重读，而非只更新变化章节
- 证据：`apps/desktop/agents/bid-writing/surface/index.tsx:377-385` 每次并行读取所有章节；`apps/desktop/agents/bid-writing/surface/index.tsx:465-506` 每次 `session.entries` 变化都安排 1.5 秒尾沿重读，并同时刷新全部项目和当前章节。
- 影响：长标书在长回复的每次流式停顿后产生 N 个章节 IPC、全项目扫描和全文重解析，持续写作时周期性卡顿。这是新证据，不是已知“打开慢”。
- 建议：根据 write/tool 事件定位变化文件，只重读该章和 project.json；全文渲染按章 memo/懒加载，项目列表用轻量事件更新。

#### P1-11 标书异步加载没有会话代际保护，快速切换可能串项目
- 证据：`apps/desktop/agents/bid-writing/surface/index.tsx:387-423` 的 effect 连续等待 project、全部章节、当前章、资料与 requirements，但无 cancelled 标志或 sessionId 校验。
- 影响：慢的旧会话读取可能晚于新会话返回，覆盖 activeProject、chapterText、setup 表单，出现标题/大纲/正文来自不同项目的状态。
- 建议：采用 AbortController 或 generation token，每次 setState 前核对请求 sessionId；切换时立即重置旧项目状态。

#### P1-12 采购审核在 renderer 同步解析全部表格且无大小/行数上限
- 证据：`apps/desktop/agents/procurement-review/surface/pack.tsx:153-177` 逐文件读取并解析全部计划与对照表；`apps/desktop/agents/procurement-review/engine/parse.ts:72-103` 将 sheet 全量转数组、再拼 CSV、再逐行解析，`XLSX.read` 为同步 CPU 工作。
- 影响：大 XLSX/CSV 会阻塞 Electron renderer，按钮、动画和其他会话同时卡住；多份对照表又产生多份完整中间数组/字符串。
- 建议：限制文件大小与行数并就地提示，把解析移到 worker/主进程，直接遍历 sheet rows，避免 XLSX→AOA→CSV→rows 的重复物化。

#### P1-13 模型拉取/测试 IPC 一旦 reject，按钮会永久卡在忙碌态
- 证据：`apps/desktop/src/shell/SettingsView.tsx:324-339` 与 `apps/desktop/src/shell/SettingsView.tsx:341-355` 都没有 try/catch/finally，清理只在正常 resolve 后执行；两个按钮又被 fetching/testing 禁用（`apps/desktop/src/shell/SettingsView.tsx:560-565`）。
- 影响：主进程异常而非普通 `{ok:false}` 时，用户只能离开重进或重启，页面还持续显示“拉取中/连接中”。
- 建议：统一 try/catch/finally，显示具体错误并允许重试；增加请求代际，避免旧响应覆盖新服务商状态。

#### P1-14 标书和采购 surface 未适配全局暗色主题
- 证据：标书根节点及按钮/卡片固定浅色和深色文字（`apps/desktop/agents/bid-writing/surface/styles.css:2-8,22-42,60-77`）；采购固定整套浅色局部变量（`apps/desktop/agents/procurement-review/surface/styles.css:1-33`）。相较之下雷达有显式 `html.dark` 覆盖（`apps/desktop/agents/tender-radar/surface/radar.css:24-32`）。
- 影响：全局切暗色后两个主要智能体仍是亮白大面板，视觉突变且与 DESIGN.md 暗色 token 契约不符。
- 建议：使用 @sparkii/theme 的全局语义变量，不为 surface 私造固定浅色；补暗色截图/对比度测试。

#### P1-15 本地身份失败会连带阻断智能体目录加载
- 证据：`apps/desktop/src/App.tsx:346-370` 把 `listAgents` 放在 `await getLocalSubject()` 之后，外层 catch 只保留空壳；agents 初值为空数组（`apps/desktop/src/App.tsx:194-197`）。
- 影响：身份 IPC 短暂失败时，首页和左栏没有任何智能体，核心功能全部不可达，也没有错误/重试入口。
- 建议：并行、独立加载 subject 与 agents；目录加载失败显示可重试错误，不应因非关键身份信息失败而清空门户。

#### P1-16 账号抽屉无条件宣称“本机 · 已加密”
- 证据：文案是静态 JSX（`packages/ui/src/patterns/Shell.tsx:361-366`）；实际会话库是普通 SQLite（`apps/desktop/electron/main/chat-session-store.ts:53-80`），代码只对 Pi 会话路径字段做 AES 加密（`apps/desktop/electron/main/chat-session-store.ts:132-162`）。
- 影响：用户会把整个数据目录理解为已加密，信任陈述超出实际保障范围，企业场景尤其敏感。
- 建议：展示真实、分项的存储状态（本地、凭据加密、字段加密、数据库是否加密），不要静态宣称整体加密。

#### P1-17 标书保存忽略快照失败，却提示“已生成版本快照”
- 证据：`apps/desktop/agents/bid-writing/surface/index.tsx:1001-1015` 不检查 `snapshot()` 返回值，继续覆盖正文并无条件显示成功文案；快照函数明确可能返回 null（`apps/desktop/agents/bid-writing/surface/version-store.ts:58-90`）。
- 影响：版本写入失败时正文已被覆盖，用户以为有回滚点实际没有，后续恢复/三方合并基线可能缺失。
- 建议：快照失败时阻止覆盖或明确警告“仅保存正文、版本失败”；成功文案根据两个结果分别生成。

#### P1-18 标书项目列表读取失败会伪装成“还没有项目”
- 证据：`apps/desktop/agents/bid-writing/surface/index.tsx:214-237` 任一列表/读取异常都 `setProjects([])`；`apps/desktop/agents/bid-writing/surface/index.tsx:1262-1274` 对空数组只显示新用户空态。
- 影响：权限、IPC 或单个损坏 project.json 可让全部项目看似消失，诱导用户重复创建，且无重试入口。
- 建议：保留错误态与上次成功列表；单项目解析失败单独标记，不让 Promise.all 拖垮整个列表。

### P2（10 条）

#### P2-1 审计筛选不符合 DESIGN.md 的三维筛选契约
- 证据：DESIGN.md:71-74 要求智能体/事件类型/结果筛选；实现只有 result 状态与一个结果下拉（`apps/desktop/src/audit/AuditView.tsx:27-37,51-61`）。
- 影响：记录量大时无法按业务智能体或事件定位问题。
- 建议：补 agent/eventType 过滤并下推到 queryAudit，避免只在前端过滤全量结果。

#### P2-2 账号抽屉“修改密码/导出审计记录”是死按钮
- 证据：`packages/ui/src/patterns/Shell.tsx:368-369` 两个 button 都没有 onClick，也未禁用或标注未开放。
- 影响：可点击但毫无反馈，用户会误以为客户端失效。
- 建议：接入真实动作；未实现前移除或 disabled + 明确说明，导出应复用审计导出。

#### P2-3 首页“最近会话”是占位卡片而非最近会话
- 证据：`apps/desktop/src/platform/HomeView.tsx:50-51` 标题下仅固定提示用户去左侧查看。
- 影响：首页信息架构承诺与内容不符，浪费首屏空间。
- 建议：展示跨智能体最近 3–5 条并可直达；未实现前移除该区块。

#### P2-4 DESIGN.md 声明的 Ctrl+K 命令面板不存在
- 证据：契约位于 DESIGN.md:41-49；Shell 的状态和 effect 仅有抽屉、重命名、搜索、窗口/主题同步（`packages/ui/src/patterns/Shell.tsx:102-136`），没有全局键盘监听或命令面板组件。
- 影响：高频导航缺少契约中的快捷入口。
- 建议：实现命令面板或修订契约，至少覆盖智能体、会话、设置、审批和审计。

#### P2-5 合同页空闲时仍每 3 秒发两个状态 IPC
- 证据：`apps/desktop/agents/contract-review/surface/index.tsx:190-213` 的 refresh 同时请求 getChatSession/getChatState，并 setInterval(3000)；message_end 等事件还会额外 refresh。
- 影响：合同 surface 停留期间永久轮询，多窗口时形成无意义 IPC 和状态更新。
- 建议：以事件为主，仅运行中低频兜底；空闲/隐藏时停止，去掉 message_end 与定时器的重复刷新。

#### P2-6 Shell 的 windowApi 每次 render 都换身份，导致反复订阅和 IPC
- 证据：`packages/ui/src/patterns/Shell.tsx:112-127` 每次 render 新建对象，而 effect 依赖 `[windowApi]`，每次都会退订、重新订阅并调用 windowIsMaximized。
- 影响：流式/运行状态更新期间产生不必要的 IPC 与监听器抖动。
- 建议：模块级取得 API 或 useMemo 稳定引用，effect 只运行一次。

#### P2-7 报告导出的主进程失败被吞掉，采购生成失败也无本地反馈
- 证据：`apps/desktop/src/App.tsx:633-637` 对 requestExportReport 直接 `.catch(() => {})`；采购导出 async 没有 try/catch（`apps/desktop/agents/procurement-review/surface/workbench.tsx:237-249`）。
- 影响：导出未生成时按钮看似无效，缺少可诊断原因。
- 建议：统一导出 busy/success/error 状态，主进程错误进报错中心；采购与合同采用同一导出反馈模式。

#### P2-8 标书用低对比灰承载有效业务信息
- 证据：项目章节/版本和顶栏版本均使用 `#94A3B8`（`apps/desktop/agents/bid-writing/surface/styles.css:70-77,90-91`），大量 hint 也如此（`apps/desktop/agents/bid-writing/surface/styles.css:211-218`）；DESIGN.md:24-25 要求次级文字至少 4.5:1。
- 影响：浅色背景下项目状态、版本与操作提示难读。
- 建议：正文级次级信息改用 `#5B6B80`，弱灰只用于非必要装饰；做自动对比度检查。

#### P2-9 未发送的 Composer 图片预览 URL 在卸载时不释放
- 证据：`packages/ui/src/patterns/ChatComposer.tsx:137-145` 管理 files，但只在发送/移除时 revoke（`packages/ui/src/patterns/ChatComposer.tsx:199-205,223-228`），没有 unmount cleanup。
- 影响：反复带图切换会话但不发送，会累积 Blob/Object URL 内存。
- 建议：用 ref 跟踪全部 previewUrl，在 files 变化和卸载时统一释放。

#### P2-10 采购页展示多个永远禁用的数据获取入口但没有原因
- 证据：OA/对照/库存/U8/在途按钮均直接 disabled（`apps/desktop/agents/procurement-review/surface/pack.tsx:337-359,384-450`）。
- 影响：首屏看似集成能力齐全，实际只能上传；禁用原因和替代路径不够明确。
- 建议：未开放功能隐藏或标注“待接入”，保留上传为明确主路径；有配置缺失时给出设置入口。

### P3（5 条）

#### P3-1 首页问候永远是“上午好”
- 证据：`apps/desktop/src/platform/HomeView.tsx:18` 为固定文案。
- 影响：下午/晚上显得粗糙。
- 建议：按本地时间生成问候，或改成不含时段的“欢迎回来”。

#### P3-2 多个 surface 偏离 DESIGN.md 字号/圆角刻度
- 证据：雷达标题 24px、按钮圆角 9px（`apps/desktop/agents/tender-radar/surface/radar.css:77,82-85`）；采购主面板 16px 圆角和 17px 标题（`apps/desktop/agents/procurement-review/surface/styles.css:118-128,264`）；合同报告 24px/11px（`apps/desktop/agents/contract-review/surface/styles.css:96-108`）；标书标题 20px/16px（`apps/desktop/agents/bid-writing/surface/styles.css:20,90`）。契约见 DESIGN.md:22-25。
- 影响：不同智能体视觉尺度不统一，增加维护分支。
- 建议：收敛到共享 token；确需文档排版例外时单独命名，不作为通用 UI 字号。

#### P3-3 只匹配归档会话时会同时显示“无匹配会话”
- 证据：`packages/ui/src/patterns/SessionList.tsx:195-198` 的 flatCount 排除 archived；后续归档却参与过滤和展示（`packages/ui/src/patterns/SessionList.tsx:206-215,250-261`）。
- 影响：搜索归档项时结果与空态文案互相矛盾。
- 建议：flatCount 与实际过滤范围一致，或把归档搜索行为明确分开。

#### P3-4 旧 workbench 实现只剩测试消费，形成平行真相源
- 证据：生产通用智能体使用 StandardChatSurface（`apps/desktop/agents/general/surface/index.tsx:1-3,63-70`）；旧 `ChatWorkbench` 仍维护另一套消息订阅/发送（`apps/desktop/src/workbench/ChatWorkbench.tsx:15-53`），全仓仅它自身和 `apps/desktop/test/chat-workbench.test.tsx:3` 引用；Composer/ToolCard 旧包装也主要由各自测试引用。
- 影响：测试继续验证非生产路径，修复容易落错文件并造成覆盖假象。
- 建议：删除旧实现与测试，或把测试迁移到标准 surface；保留的纯 re-export 应有明确兼容理由。

#### P3-5 底部“一句话状态”被固定为空字符串
- 证据：`apps/desktop/src/App.tsx:583` 的 `statusText = ''`，再传给 Shell（`apps/desktop/src/App.tsx:688-695`）；DESIGN.md:45-47 要求底部一句话状态。
- 影响：状态栏缺少当前工作上下文，只剩运行占用信息。
- 建议：从当前会话/工作流/解析状态派生简短状态，无状态时隐藏文本区而非保留空契约。

## 3. 优先级建议

1. 先修 P0-1，避免标书资料在项目内被替换为无效文件；随后处理 P1-2、P1-17 这两类输入/版本数据可信问题。
2. 再统一会话权威状态：P1-3、P1-8、P1-9、P1-11、P1-18 都会让 UI 显示空、错或过期内容，适合共用“加载代际 + 错误态 + 可恢复选择”方案。
3. 性能优先处理 P1-1、P1-4、P1-10、P1-12：它们分别位于启动、所有聊天、标书持续写作和采购大文件主路径，收益最大。
4. 最后做设计系统收敛（暗色、对比度、字号）和占位/死入口清理。此次未启动应用，以上问题均为代码路径可确认的静态审计结论；实际耗时、内存峰值与视觉像素效果仍需后续运行时 profiling/截图验证。
