# 2026-12-01 全功能审计 · 当前 main 复核与 P1 修复清单

日期：2026-12-02
被复核报告：`docs/superpowers/reports/2026-12-01-desktop-full-inventory-audit.md`（34 条：P0 1 / P1 18 / P2 10 / P3 5）
基线：`main` HEAD `35711d8`（`git fetch` 后 `origin/main` = `35711d8`，`git merge-base --is-ancestor 35711d8 HEAD` 通过）
方法：只读静态核对。每条重新定位到当前 `file:line` 与触发路径；未启动 Electron / dev server，未修改任何产品代码，未提交除本文件以外的内容。

## 0. 复核结论计数

| 结论 | 数量 | 条目 |
|---|---|---|
| 已修 | 8 | P0-1、P1-14、P1-16、P2-2、P2-3、P2-8、P3-1、P3-2 |
| 仍成立 | 26 | P1-1…P1-13、P1-15、P1-17、P1-18、P2-1、P2-4…P2-7、P2-9、P2-10、P3-3、P3-4、P3-5 |
| 不再适用 | 0 | — |

分档：P0 1 已修；P1 2 已修（14/16）、16 仍成立（其中 P1-2 被 `c6fec94` 弱化，仅剩附件丢失）；P2 3 已修（2/3/8）、7 仍成立（P2-4 收窄为"仅首页生效"）；P3 2 已修（1/2）、3 仍成立。
说明：报告原文要求"按当前 main 重新核对 file:line"，因此下表的行号全部为 `35711d8` 实测值，与原报告行号可能不同。

## 1. 逐条复核总表

| 编号 | 结论 | 当前证据（`35711d8`） | 复核说明 |
|---|---|---|---|
| P0-1 | 已修 | `apps/desktop/agents/bid-writing/surface/index.tsx:1376-1396`；`.../material-import.ts:194` | `354e7e2` 起二进制走 `workspaceWriteBytes` 保存原 bytes，解析文本另落 `input/<原名>.md`；不再写占位文本。 |
| P1-1 | 仍成立 | `apps/desktop/src/App.tsx:419`（`refreshSessions(_agentId)` 忽略参数）、`:423`（`listChatSessions(undefined)`）、`:609`（每个智能体各调一次） | 启动仍是 N 轮全量目录；仅"同一刷新内按 workspace 缓存 project.json"（`:453-472`）比原报告好一点。 |
| P1-2 | 仍成立（弱化） | `packages/ui/src/patterns/ChatComposer.tsx:243-245`；`apps/desktop/src/surface/standard-chat.tsx:657-683` | `c6fec94` 后失败会把**文字**回填成 unsent 气泡并给原因，但附件已被 composer 清空，无法原样重试。 |
| P1-3 | 仍成立 | `apps/desktop/src/surface/use-agent-session.ts:54`、`:88-95` | 快照 reject 仍只放开事件闸门，无 error/retry 态，旧内容被 `EMPTY` 清掉。 |
| P1-4 | 仍成立 | `standard-chat.tsx:73-107`（`followingCustomsUntilMessage` 每条 assistant 前后各扫一遍）、`:802-804`（每 render 重建 timeline）、`:820-900`（全量 timeline 直挂） | O(n²) 关联扫描与全量 Markdown 重建均未改；无 memo、无窗口化。 |
| P1-5 | 仍成立 | `packages/ui/src/patterns/ToolCard.tsx:27-28` | 仍是 `result ? 'ok' : 'running'`，与调用方 `result !== undefined` 语义冲突。 |
| P1-6 | 仍成立 | `packages/ui/src/patterns/SessionList.tsx:283`；`apps/desktop/src/App.tsx:561-567` | 右键删除直接执行，无确认、无 catch、无失败回滚。 |
| P1-7 | 仍成立 | `apps/desktop/src/audit/AuditView.tsx:31`（无 limit/catch）、`:67`（空数组即"暂无审计记录"） | 全量查询 + 失败与空态不可区分均未改。 |
| P1-8 | 仍成立 | `apps/desktop/agents/tender-radar/surface/index.tsx:296-304`、`:184-207` | 代码注释明确"Never adopt an incoming historical session"，挂载即 `createSession`，侧栏历史不可回访。 |
| P1-9 | 仍成立 | `apps/desktop/agents/knowledge-qa/surface/index.tsx:35`、`:127`、`:137-143`；`apps/desktop/electron/main/ipc.ts:1114` | 选择只存组件内 `bySession`；主进程仍是内存 Map，且没有 `getSessionKnowledge` 之类的回读 IPC。 |
| P1-10 | 仍成立 | `bid-writing/surface/index.tsx:1279-1282`（1.5s 尾沿）、`:1235-1277`、`:1200-1232`、`:875-905` | 每次流式停顿仍：读 project.json → 全章节读一遍算状态 → 再全章节读一遍渲染 → 刷新 requirements + 项目列表。 |
| P1-11 | 仍成立 | `bid-writing/surface/index.tsx:909-951` | 会话加载链路（project → 全章 → 当前章 → 资料/要求）仍无 cancelled 标志、无 sessionId 校验。 |
| P1-12 | 仍成立 | `apps/desktop/agents/procurement-review/surface/pack.tsx:153-166`；`.../engine/parse.ts:72-98` | renderer 内 `XLSX.read` 同步解析，仍走 AOA→CSV→逐行 parseCsv，无大小/行数上限。 |
| P1-13 | 仍成立 | `apps/desktop/src/shell/SettingsView.tsx:324-339`、`:341-357` | `fetchModels`/`testConnection` 仍无 try/catch/finally，reject 时 fetching/testing 永真。 |
| P1-14 | 已修 | `bid-writing/surface/styles.css:1-40`；`procurement-review/surface/styles.css:1-23` | `4c926a3` 起两个 surface 的颜色全部别名到 `--color-*`；`4756ee3` 清掉标书剩余字面色，两文件现在 0 个十六进制值。 |
| P1-15 | 仍成立 | `apps/desktop/src/App.tsx:365-369`（先 `await getLocalSubject()`）、`:378`（`listAgents` 在其后）、`:200`（agents 初值 `[]`） | 身份 IPC reject 时 `listAgents` 根本不会被调用，首页显示"还没有安装智能体"，无重试入口。 |
| P1-16 | 已修 | `packages/ui/src/patterns/Shell.tsx:361-366` | `d1444ec` 改成事实陈述：凭据→系统 Keyring、会话库→"本机存储 · 未加密"、审计归属→本机账号。 |
| P1-17 | 仍成立 | `bid-writing/surface/index.tsx:1883`（`await snapshot(...)` 返回值丢弃）、`:1904`（成功文案只看 `writeChapter`） | 快照失败仍会覆盖正文并显示"已保存并生成版本快照"。 |
| P1-18 | 仍成立 | `bid-writing/surface/index.tsx:686-689`；`.../project-list-view.tsx:441-442` | 目录/读取异常 → `setProjects([])`，加载完即"还没有项目 · 新建"首用空态；单个损坏 project.json 仍被静默过滤。 |
| P2-1 | 仍成立 | `apps/desktop/src/audit/AuditView.tsx:27-61` vs `DESIGN.md:86` | 仍只有"结果"一个下拉，缺智能体/事件类型维度，且过滤在 renderer 全量做。 |
| P2-2 | 已修 | `Shell.tsx:428-437`（导出审计已接线）、`:402-414`（外观已接线） | `d1444ec` 删掉死按钮，改为"导出审计记录 → onExportAudit"和"外观与显示"两个真实动作。 |
| P2-3 | 已修 | `apps/desktop/src/platform/HomeView.tsx:378-417` | `d19ed28` 首页"最近会话"改为真实 `recent` 列表，可直达会话。 |
| P2-4 | 仍成立（仅首页） | `HomeView.tsx:113-123`（window keydown 仅挂载在首页）、`:155-183`（面板本体） | `d19ed28` 做了命令面板，但只在首页生效；`DESIGN.md:60` 写的是"全局"。 |
| P2-5 | 仍成立 | `apps/desktop/agents/contract-review/surface/index.tsx:190-211`、`:208` | 仍每 3s 拉 `getChatSession`+`getChatState`，且 `message_end` 还会额外刷新一次。 |
| P2-6 | 仍成立 | `Shell.tsx:116-131` | `windowApi` 每次 render 新建，effect 依赖 `[windowApi]` → 每 render 退订/重订并重发 `windowIsMaximized`。 |
| P2-7 | 仍成立 | `apps/desktop/src/App.tsx:721`（`.catch(() => {})`）；`procurement-review/surface/workbench.tsx:237-248` | 导出失败仍无 UI 反馈；采购导出 async IIFE 无 try/catch。 |
| P2-8 | 已修 | `bid-writing/surface/styles.css`（`#94A3B8` 全库 0 命中） | `4756ee3` 把三级文字改成 `--color-textMuted`，弱灰只留元信息。 |
| P2-9 | 仍成立 | `ChatComposer.tsx:243-245`、`:253-262` | 只在发送/移除时 revoke，仍无 unmount 清理，带图切会话会累积 Object URL。 |
| P2-10 | 仍成立 | `procurement-review/surface/pack.tsx:337`、`:358`、`:384`、`:419`、`:450` | 五个数据获取入口仍裸 `disabled`，无"待接入"或配置入口说明。 |
| P3-1 | 已修 | `HomeView.tsx:149`（`greetingForHour(...)`） | `d19ed28` 按本地小时生成问候。 |
| P3-2 | 已修 | 四个 surface 的 CSS 字号/圆角均走 `--font-size-*`/`--radius-*`（仅剩 `styles.css:570` 的 `1.1em` 相对字号与 pill 的 999px/50%） | `126c7b4`、`78f3d56` 收敛；剩余值不是契约偏差。 |
| P3-3 | 仍成立 | `SessionList.tsx:195-198`（flatCount 排除 archived）、`:206-207`（归档参与过滤）、`:261` | 只匹配归档项时右侧仍弹"无匹配会话"，与已渲染的归档行矛盾。 |
| P3-4 | 仍成立 | `apps/desktop/src/workbench/ChatWorkbench.tsx:15`；`apps/desktop/test/chat-workbench.test.tsx:3` 是唯一消费方 | 旧实现与旧测试仍在，形成平行真相源。 |
| P3-5 | 仍成立 | `apps/desktop/src/App.tsx:647`（`statusText = ''`）、`:789`（传给 Shell） | 底部状态栏仍无一句话上下文；`DESIGN.md:59` 要求运行时事实 + 异常诊断。 |

## 2. 第一批：稳定性 / 数据正确（9 条，按影响排序）

会丢数据、状态错、静默失败，建议先派这一批；每条都只动局部文件，除 P1-9 外不新增 IPC。

### S1 · P1-17 保存忽略快照失败却宣称"已生成版本快照"（数据可信，最高）
- 解决：`bid-writing/surface/index.tsx:1883` 丢弃 `snapshot()` 的 null；`:1904` 成功文案只看 `writeChapter`。
- 最小修复：快照返回 null 时不覆盖正文（fail closed），或明确提示"仅保存正文、版本失败"；成功文案按两个结果分别生成。合并路径 `:1946` 同样要处理。
- 测试：`version-store` 快照写失败（mock workspaceWrite 返回 `{ok:false}`）时正文不变 + 文案不含"版本快照"；成功路径断言 index 多一版。
- 风险：低，只动标书 surface 的保存回调；`snapshot` 的 fail-closed 语义已是契约。

### S2 · P1-3 会话快照失败被伪装成空会话
- 解决：`surface/use-agent-session.ts:54` 先清空，`:88-95` reject 只放开闸门。
- 最小修复：加 `loading/error` 两态与 `retry()`；失败时保留旧 snapshot 不清空；缓冲事件在恢复后按序回放（复用现有 generation 机制）。
- 测试：mock `openChatSession` reject → 断言 error 态可重试、旧条目未被清空；重试成功后缓冲事件不丢。
- 风险：中，`useAgentSession` 是六个 surface 共用的会话数据面（契约改动要所有 surface 回归）。

### S3 · P1-18 项目列表读取失败伪装成"还没有项目"
- 解决：`bid-writing/surface/index.tsx:686-689` catch 里 `setProjects([])`；`project-list-view.tsx:441-442` 首用空态。
- 最小修复：保留上次成功列表 + 独立 error 态（带重试）；`readProject` 返回 null 的单个项目单独标记"无法读取"，不整体消失。
- 测试：目录 IPC reject → 保留旧列表并显示可重试错误；单个 project.json 损坏 → 该项目行带错误标记、其余正常。
- 风险：低，单文件 + 纯展示组件。

### S4 · P1-11 标书异步加载无代际保护，快速切会话可串项目
- 解决：`bid-writing/surface/index.tsx:909-951` 无 cancelled/sessionId 校验。
- 最小修复：effect 内加 generation token（或 AbortController），每次 `setState` 前比对当前 sessionId；切换时立即清空 `activeProject`/`chapterText`/setup 表单。
- 测试：两次快速切会话（旧请求延迟返回）断言最终状态属于新会话；切到空会话时旧标题/大纲被清空。
- 风险：低-中，单文件；注意与 P1-10 共用同一 effect 区域，建议同批。

### S5 · P1-9 知识问答选库在切页后丢失、UI 与主进程不一致
- 解决：`knowledge-qa/surface/index.tsx:35,127` 组件内 Map；`electron/main/ipc.ts:1114` 内存 Map，无回读 IPC。
- 最小修复：新增 `getSessionKnowledge(sessionId)`（ipc + preload + api 类型），surface 在 `setSessionKnowledge` 成功后回读；主进程 Map 仍在时至少保证"读到的就是主进程当前值"；长期落进会话记录。
- 测试：切走再切回后选择器显示主进程真实值；`setSessionKnowledge` 失败时不改 UI 状态；draft→session 迁移后选择跟随。
- 风险：高（唯一新增 IPC 的条目），会动 `ipc.ts`/preload/`api` 类型共享契约；派工前先确认版本兼容策略。

### S6 · P1-6 会话删除无确认、无失败反馈
- 解决：`SessionList.tsx:283` 直接 `onDelete`；`App.tsx:561-567` 无确认无 catch。
- 最小修复：菜单点击 → 确认对话框（显示智能体/会话名）→ 主进程成功后更新列表；失败保留原状态并进报错中心。
- 测试：取消确认不发 IPC；IPC reject 时列表不变且有错误提示；确认后当前会话被清空且侧栏移除。
- 风险：低，`SessionList` + `App.onDeleteSession` 两点。

### S7 · P1-5 工具返回 falsy 结果永久显示"运行中"
- 解决：`packages/ui/src/patterns/ToolCard.tsx:27-28` 用真值判断完成。
- 最小修复：改成 `result !== undefined`（与 `standard-chat.tsx:848` 的完成判定一致），最终状态由 `isError`/`awaitingApproval` 决定。
- 测试：`result={false}`/`{0}`/`{''}` 渲染"完成"；`awaitingApproval` 优先显示"等待审批"。
- 风险：低，但 `ToolCard` 被所有 surface 与旧测试共用，改完跑整个 UI 测试面。

### S8 · P1-2 发送失败丢附件（文字已能保住）
- 解决：`ChatComposer.tsx:243-245` 先清空；`standard-chat.tsx:657-683` 只回填文字。
- 最小修复：`onSend` 改为返回 `Promise<boolean>` 或回调，composer 仅在成功时清理；失败保留 `files` 与草稿（可先本地持久草稿）。
- 测试：prompt 返回 `{ok:false}` 时输入框与附件仍在、可直接重发；成功时两者都清空且 previewUrl 被 revoke。
- 风险：中，`ChatComposer` 的 `onSend` 形状被通用/标书/雷达多处调用，改签名要一并改调用点。

### S9 · P1-15 身份失败连带阻断智能体目录
- 解决：`App.tsx:365-378` 串行 `await getLocalSubject()` 后再 `listAgents`，失败即无 agents。
- 最小修复：两个请求并行、各自独立 catch；目录失败保留空壳 + 可重试错误态（不要静默显示"还没有安装智能体"）。
- 测试：mock `getLocalSubject` reject 时 `listAgents` 仍被调用且智能体可见；`listAgents` reject 时显示错误与重试按钮。
- 风险：低-中，与 P1-1 同处 App 启动 effect（见冲突 C1）。

## 3. 第二批：性能（8 条）

按"发生频率 × 单次成本"排序：P1-1 每次启动、P1-4 每次流式（所有聊天）、P1-10 标书持续写作、P1-12 大文件、P1-7 审计长期增长，其余是常驻抖动。

### F1 · P1-1 启动按智能体数量重复拉全量会话
- 解决：`App.tsx:419` 忽略参数、`:423` 取全量、`:609` 每个智能体各调一次。
- 最小修复：启动只刷一次全量（`sessionsLoaded` 后一次），单智能体操作传 profileId 并在主进程按 profile 过滤；project.json 名称跨刷新缓存。
- 测试：启动只发一次 `listChatSessions`（现有 App 测试可断言调用次数）；切智能体不触发全量列表。
- 风险：中，`App.tsx` 会话目录是壳层契约；同批与 S9 改同一 effect。

### F2 · P1-4 流式每拍全量重建 + O(n²) 关联扫描
- 解决：`standard-chat.tsx:73-107` 每条 assistant 前后扫描；`:802-900` 全量重建 timeline/Markdown。
- 最小修复：一次遍历预计算 custom 分组（assistantId → following）；历史消息与 Markdown 用 memo（只更新流式尾条）；长历史再加窗口化。
- 测试：1000 条历史下流式 tick 的渲染次数（React Profiler 或渲染计数 spy）与 `followingCustoms` 调用次数线性增长；现有聊天回归。
- 风险：中，`standard-chat` 是六个 surface 的共用渲染面；改分组算法必须保留 custom 折叠语义。

### F3 · P1-10 标书流式停顿整本重读（同拍读两遍章节）
- 解决：`bid-writing/surface/index.tsx:1279-1282` 1.5s 尾沿；`:1235-1277` 与 `:1200-1232`、`:875-905` 各自全章读取。
- 最小修复：以 `session.entries` 末尾的 write/tool 事件定位被改文件，只重读该章；`syncChapterStatusFromDisk` 与 `refreshFullChapters` 合并成一次读取；项目列表改成轻量事件更新。
- 测试：一次流式停顿只产生 1 次 project.json + 1 次变更章节读（spy `workspaceRead` 计数）；未变章节不重读、全文视图仍跟随磁盘。
- 风险：中-高，同一文件的章节基线逻辑（`chapterFileBasesRef`）是 P1-17/章节状态机的基础，改错会让"草稿"状态错。

### F4 · P1-12 采购同步解析大表
- 解决：`pack.tsx:153-166` 全文件 `arrayBuffer()/text()`；`engine/parse.ts:72-98` 已在 renderer 同步 `XLSX.read`。
- 最小修复：先加大小/行数上限并就地提示（10MB / 5 万行起步）；再把解析移主进程或 worker，直接遍历 sheet rows，去掉 AOA→CSV→rows 的重复物化。
- 测试：超限文件给出明确拒绝且不进入解析；同一样例表在新旧路径下解析结果逐行一致。
- 风险：中，`parse.ts` 的输出被 evaluation/导出共用，要锁住行对象形状。

### F5 · P1-7 审计全量取数与"失败=空记录"
- 解决：`AuditView.tsx:31` 无 limit/catch，`:67` 空数组即"暂无审计记录"。
- 最小修复：`queryAudit` 加分页/时间窗（主进程下推），renderer 表格虚拟化；补 loading/error/retry。错误态部分建议并入第一批 S2/S3 同一套三态写法。
- 测试：1000 条记录只取首页；IPC reject 显示错误而非"暂无记录"；导出仍是完整 JSONL。
- 风险：中-高，`queryAudit` 是审计共享契约（审计页 + 账号抽屉导出 + 测试），加参数只能向后兼容。

### F6 · P2-5 合同页空闲仍每 3 秒两个 IPC
- 解决：`contract-review/surface/index.tsx:190-211`。
- 最小修复：以事件为主；仅 `running/streaming` 时低频兜底，空闲/隐藏时停表；去掉 `message_end` 与定时器的重复刷新。
- 测试：空闲 10s 内不再发 `getChatState`；运行中仍有兜底刷新。
- 风险：低，单 surface。

### F7 · P2-6 Shell 的 windowApi 每次 render 换身份
- 解决：`packages/ui/src/patterns/Shell.tsx:116-131`。
- 最小修复：模块级取一次 API 或 `useMemo(() => ..., [])`，effect 只跑一次。
- 测试：连续重渲染不重复订阅 `window-maximized` / 不重复调 `windowIsMaximized`。
- 风险：低，`Shell` 是壳层共享组件（所有 surface 包在里面），行为不变只改引用稳定性。

### F8 · P2-9 未发送图片预览 URL 不释放
- 解决：`ChatComposer.tsx:243-245`、`:253-262` 只在发送/移除时 revoke。
- 最小修复：ref 跟踪所有 `previewUrl`，`files` 变化与 unmount 时统一释放。
- 测试：带图不发送直接卸载，`URL.revokeObjectURL` 被调用次数 = 创建次数。
- 风险：低，单组件。

## 4. 第三批：体验（9 条）

### X1 · P1-8 招标雷达忽略用户选中的历史会话
- 解决：`tender-radar/surface/index.tsx:296-304`（注释明确不采纳历史）、`:184-207`（挂载即建）。
- 最小修复：隐私隔离作用在"选中的 session"上（用户点历史 → 采用该 session 并确认隔离），而不是抛弃它；若产品决定禁止回访，则隐藏雷达历史入口并说明。
- 测试：从侧栏打开历史 → 面板显示同一 sessionId 的条目；隐私切换后旧会话被隔离/新建。
- 风险：中，雷达 surface 的 10 个隐私用例断言 `createSession` 次数（代码注释已列出），改行为必须同步这些用例。

### X2 · P1-13 拉取/测试 IPC reject 后按钮永久忙碌
- 解决：`SettingsView.tsx:324-339`、`:341-357` 无 try/catch/finally。
- 最小修复：try/catch/finally 复位 + 展示具体错误；加请求代际避免旧响应覆盖新服务商。
- 测试：`listModels` reject → 按钮可再点、错误可见；连续切换服务商时旧响应不写状态。
- 风险：低，单 pane。

### X3 · P2-1 审计缺三维筛选
- 解决：`AuditView.tsx:27-61` 只有 result 下拉，`DESIGN.md:86` 要求智能体/事件类型/结果。
- 最小修复：补 agent/eventType 两个筛选项，并下推到 `queryAudit`；与 F5 的分页一起做。
- 测试：按智能体筛选只返回该 agent 记录；与结果筛选可叠加。
- 风险：中，与 F5 共用 `queryAudit` 契约（同批派工）。

### X4 · P2-4 Ctrl+K 只在首页生效
- 解决：`HomeView.tsx:113-123` 监听挂在首页；`DESIGN.md:60` 要求全局。
- 最小修复：把监听与面板提升到 `Shell`（或 App），首页按钮变成"打开同一个面板"；或修订 DESIGN.md 明确"仅首页"。
- 测试：在智能体表面按 Ctrl+K 仍打开命令面板并可跳转；Escape 关闭。
- 风险：中，`Shell` + `HomeView` 两处，注意别抢输入框里的 Ctrl+K。

### X5 · P2-7 导出失败无反馈
- 解决：`App.tsx:721` `.catch(() => {})`；`procurement workbench.tsx:237-248` 无 try/catch。
- 最小修复：统一导出 busy/success/error 三态，主进程错误进报错中心；采购与合同复用同一反馈。
- 测试：`requestExportReport` reject → 按钮恢复 + 可见错误；成功路径不重复提示。
- 风险：低-中，`AgentSurfaceActions.requestExport` 是多 surface 共享动作。

### X6 · P2-10 采购五个禁用入口无原因
- 解决：`procurement pack.tsx:337`、`:358`、`:384`、`:419`、`:450`。
- 最小修复：未开放功能隐藏或加"待接入"标签；保留上传为主路径；配置缺失时给设置入口。
- 测试：快照断言不再出现无说明的死按钮；"待接入"文案与 title 可达。
- 风险：低，纯展示。

### X7 · P3-3 只命中归档时同时显示"无匹配会话"
- 解决：`SessionList.tsx:195-198` flatCount 排除 archived，`:206-207` 归档仍参与过滤。
- 最小修复：flatCount 与实际可渲染集合一致（含归档），或搜索时把归档并入同一结果集。
- 测试：只命中归档项时无空态文案；命中 0 项时才显示。
- 风险：低。

### X8 · P3-4 旧 ChatWorkbench 平行真相源
- 解决：`apps/desktop/src/workbench/ChatWorkbench.tsx:15`，唯一消费方是 `apps/desktop/test/chat-workbench.test.tsx:3`。
- 最小修复：删除旧实现与旧测试，或把测试迁到 `StandardChatSurface`；保留需写明兼容理由。
- 测试：删除后全量测试绿；覆盖度迁到标准 surface 的等价断言。
- 风险：低（测试替换），但要确认没有外部 import 路径。

### X9 · P3-5 底部一句话状态恒为空
- 解决：`App.tsx:647`、`:789`；`DESIGN.md:59`。
- 最小修复：从当前会话/工作流/解析状态派生一句短状态；无状态时隐藏文本区。
- 测试：运行中显示"正在运行 · 智能体名"，空闲时不渲染空文案。
- 风险：低，`Shell` 的 `statusText` 已是可选 prop。

## 5. 依赖与撞车提示（派工前必读）

- **C1 · `apps/desktop/src/App.tsx` 启动块**：F1（P1-1）与 S9（P1-15）改同一个 init effect（`:362-394`）；X9（P3-5）也在同文件（`:647/789`）。建议一个 worker 一次改完，或 F1 → S9 串行。
- **C2 · `apps/desktop/agents/bid-writing/surface/index.tsx`（2753 行单文件）**：S1（P1-17）、S3（P1-18）、S4（P1-11）、F3（P1-10）全在同一个文件；S4 与 F3 改的是同一段会话加载/重读代码（`:909-951` 与 `:1235-1282`）。**必须先 S4 后 F3**，否则代际保护会被重读逻辑绕开；S1 可并行（保存回调，`:1876-1905`）。
- **C3 · 会话数据面**：S2（P1-3，`use-agent-session.ts`）是 S8（P1-2，`standard-chat.tsx`）、F2（P1-4）与所有 surface 的上游。S2 先合，再动 F2 的渲染算法。
- **C4 · 审计契约**：F5（P1-7）与 X3（P2-1）共用 `queryAudit`（`ipc.ts` + `AuditView.tsx` + 账号抽屉导出），同批派工，且只能加向后兼容参数。
- **C5 · 会话列表**：S6（P1-6）与 X7（P3-3）同改 `SessionList.tsx`（`:195-207` 与 `:283`），可同批。
- **C6 · 唯一新增共享契约**：S5（P1-9）要加 `getSessionKnowledge` IPC，动 `electron/main/ipc.ts`、preload、`api` 类型三处；其余 25 条都不需要改 IPC 契约。
- **C7 · 雷达隐私用例**：X1（P1-8）改行为必须同步 tender-radar 的隐私测试（代码注释点明 10 个用例断言 `createSession` 次数）。

## 6. 未核实项

- P1-4、P1-10、P1-12 的实际卡顿/内存峰值：本次未启动应用，只有静态调用路径证据，需后续 profiling。
- P1-14 的暗色实测对比度：静态确认无字面色与硬编码字号，但未截图比对（延续上份报告的"深色需实测"结论）。
- P2-4 是否算"契约已满足"取决于产品对"全局"的定义；本报告按 DESIGN.md 字面判为仅首页。

## 7. 交付边界

只新增本报告文件；未启动 Electron/dev server，未改产品代码，未 push、未合 main、未开 PR。
