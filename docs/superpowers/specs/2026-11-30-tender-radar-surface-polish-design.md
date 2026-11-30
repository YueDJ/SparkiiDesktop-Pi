# 招标雷达 surface 细节修复：字号、附件、对话、视图快照

日期：2026-11-30 · 状态：已实现（待架构复核）

## 背景

商机雷达（`agents/tender-radar`）是可用的，但细节拖累体验：字号低于 DESIGN.md 的刻度；附件只能下载；
对话把整个 context pack `JSON.stringify` 进用户消息；筛选/KPI 数字随筛选变化；团队商机只取前 100 条。
技术设计 §6.2 原本要求"不把整个列表塞进提示词"，实现跑偏。

## 决策

1. **字号刻度**：`radar.css` 引入 `--fs-*` 变量，正文 14px、次级 12–13px、元信息 11.5px，标题 18–28px；
   次级文字 `#5F6F86`（浅）/`#93A4BB`（暗），保证 4.5:1；单测直接算相对亮度对比度，不只断言字符串。
2. **附件文件化**：附件行变文件卡片（类型徽标 + 名称 + 大小 + 来源），提供`预览`/`在本机打开`/`下载`。
   新增主进程 `sparkii:openAttachmentFile`：渲染层给字节，主进程校验名/扩展名/大小（仅文档类、≤32MB、
   禁可执行），写入 temp 后交给系统默认程序；渲染层永远不提供目标路径。团队附件首次打开后缓存到
   `agent-data/tender-radar/<principal>/radar-cache/attachments/…`，之后不走网络。
3. **对话物理 fork**：把 `src/surface/standard-chat.tsx` 复制为
   `agents/tender-radar/surface/components/radar-chat-surface.tsx`（与 `bid-writing` 的既有先例一致），
   拿到 Markdown、工具卡、队列、停止、上下文用量、模型/思考档位、审批内联卡与"回到最新"。
   面板头独立渲染隐私开关（会话重建期间也不会消失）；雷达智能体没有文件工具，故隐藏上传入口。
4. **零 context 注入 + `radar.view.get`**：工具声明在连接器注册表（平台），可见性由智能体 manifest 白名单决定，
   执行在 main 的 local executor。渲染层防抖 200ms 推送"当前界面投影"（范围/筛选/前 60 行/选中项/UI 标志），
   main 按会话存内存（TTL 10 分钟、64KB 上限、64 个会话），返回前逐字段重建、用持久化开关复核，
   并用 main 自己从本地存储读出的私有 id 集合判定私有性（渲染层的 `private` 标记只作提示）。
   返回前 30 行：`counts.visible` 是全量匹配数、`truncated` 标截断、`ageMs` 标快照年龄；
   隐私关闭时私有行被丢弃并回报 `hiddenPrivateItems`；关闭开关会清空全部快照。
   高频读投影不写审计（失败仍写），避免冲掉真实写操作。

### 架构复核后的修订（2026-11-30，两轮）

- 私有性由 main 判定（`personal.read` 的 manual id 集合），不再信任渲染层自报的 `private`。
- `truncated`/`counts.visible`/`ageMs` 语义补齐，工具描述与系统提示词同步（含 mock 声明）。
- `view.snapshot` 走 `quietLocalActions`，不写审计。
- `openAttachmentFile` 增加发送方校验（仅应用窗口）、≥1h 与退出时清理 temp 副本、长文件名保留扩展名。
- 组合框在会话准备期间仍可输入（只禁发送）；隐私守卫抽成 `send-guard.ts` 并单测。
- mock 模式不封对话，但面板显示"演示"徽标、系统提示词要求先声明演示数据，避免把演示商机说成真实服务。
- 聚合口径（counts）只统计模型可见的行；`我的` 范围且开关关闭时 counts 全零，`hiddenPrivateItems` 由渲染层如实上报。
- `radar.view.get` 的"界面没打开"改为 `{ available: false, reason }` 的**成功结果**：连接器读路径会把错误码压平成 `CONNECTOR_DENIED`，用错误码做触发条件的提示词规则会失效。
- 快照在面板卸载时用 `view.clear` 清掉；关闭隐私开关只清当前 principal 的投影，不动其他窗口。
- 写入确认文案按动作区分后果（导出/取消/配置/团队写入），不再一律说"写入团队数据"。
- `PersonalStore` 降级白名单反转为"只把业务判决当非致命"，损坏的 store 不会退化成逐次报错。
- 附件：`在本机打开` 只对主进程白名单内的扩展名出现；长文件名保留扩展名；temp 副本 1 小时/退出清理；渲染层与主进程各做一次 32MB 前置检查。
- 详情 tab 恢复 `aria-label`（稳定可测的名字），补齐 roving tabindex/左右键，`aria-controls` 仅指向当前渲染的面板。
- 团队详评生成期间"取消"不再被 `busy` 禁用（此前按钮在需要时恰好是死的）。

### 平台侧修复（模型读工具在暖进程复用时失效）

`bindConnectorRead` 只挂在 `ensureProcessPipe` 里，而后者按 client 去重：同一子进程被借给下一条会话时直接早退，
所以 `radar.view.get` / `tender.search` 等 main-host 读工具拿到的是**上一条会话的旧捕获**，
守卫抛错后被 supervisor 折叠成 `{"code":"CONNECTOR_DENIED","message":"unhandled"}`，审计里没有任何记录。
旧聊天不调用工具，所以这个问题从未暴露。

修法：像 `bindProposalRequests`/`bindRuntimeActions` 一样，在 `ensureOpenSessionOwned`、
`openOrCreateSession`（已有会话与新建会话两条路径）显式重绑 `bindConnectorRead`；
读桥内的任何异常都写 `tool.read.failed` 审计 + 日志并回一条可读错误，不再出现无信息的 "unhandled"。
回归测试：`ipc.test.ts` 的 "rebinds connector reads when a warm runtime process is lent to another session"
（去掉修复即失败）。

重绑之后暴露出第二层问题：子进程与主进程的 `sessionGeneration` 计数器会漂移（子进程只在 `new_session`/`switch_session` 自增，
主进程只在收到带 `sessionGeneration` 的响应时同步），于是读请求被 `assertRuntimeRequest` 判为 stale。
读请求的陈旧保护实际由 **origin token**（`resolveRuntimeOrigin` 会校验当前 admission）承担，所以读路径改用
`assertReadRuntimeRequest`：客户端同一性 + 绑定活性必须满足，代际只记录一次 `warn`（child/main 两个值）不再拒绝；
写路径（proposal/action）保持严格校验不变。回归测试："accepts a read whose generation counter skews…"。
后续可把代际的唯一来源收归池子，或让子进程在每个响应里带上代际让主进程重新同步。
5. **P0/P1 修复**：共享附件保留原名；下载/导出统一走 `safeFilename` + 延时 revoke；`PersonalStore` 只在
   传输/权限类失败时下线；筛选 options 与 KPI 用 scope 内全集；游标分页（`page.cursor/hasMore`，滚动到底加载）；
   虚拟化行高实测；破坏性操作（删批注/联系人）确认；时间统一 `formatWhen`；未配置态与离线态分开报错；
   额度/动态失败可见并在生成后刷新；手动录入前置校验；共享失败明确"本地已存、团队未共享"。
6. **主进程写确认人话化**：原生确认框显示"生成团队详评（T-001）/ 该操作会写入团队数据并记录审计"，
   原始 action id 只留在审计。保留双层确认（界面确认 + 主进程确认），不放宽写入门槛。

## 文件

- `surface/model.ts`：`buildViewSnapshot`（替代 context pack）、`safeFilename`、`formatWhen`。
- `surface/index.tsx`：分页、KPI/facets、快照推送、附件读写/本机打开、对话面板接线。
- `surface/components/`：`radar-chat-surface.tsx`（fork）、`document-preview.tsx`、`radar-detail.tsx`、
  `radar-list.tsx`、`radar-forms.tsx`、`icons.tsx`；删除旧 `radar-chat.tsx`。
- `surface/radar.css`：字号/对比度/布局重排（含新附件与面板样式）。
- `electron/main/tender-radar-view-snapshot.ts`：快照存储 + 净化器。
- `electron/main/open-attachment.ts` + `ipc.ts`：`sparkii:openAttachmentFile`。
- `electron/main/{tender-radar-local-actions,tender-radar-local-tools,external-service-registration}.ts`：
  `view.snapshot` 动作、`radar.view.get` 执行器、隐私收紧时清空快照。
- `packages/connectors/src/tender-radar/tools.ts`：`radar.view.get` 声明。
- `packages/ui/src/patterns/ChatComposer.tsx`：`hideAttachments`、`disabledReason`（加法）。
- `agent/{manifest.yaml,tools.yaml,capabilities.ts,prompts/system.md}`、`security/roles.yaml`。

## 测试

`tender-radar-*` 全绿（含 send-guard、快照端到端、对比度），含：快照隐私（关闭时无私有行/无批注/无未知字段）、`VIEW_UNAVAILABLE` 降级、
本机打开的扩展名/大小/路径消毒、快照 TTL 与清理、快照上限 30 条、字号与断点断言、零 context 注入。
另跑 `tsc`（renderer + electron）、`eslint`、`vite build`。

## 复核遗留（明确不做或后续）

- 服务端筛选/排序/总数：客户端仍在已加载窗口内筛选排序；连接器已具备 `q/category/region/status/minScore` 与 `PageInfo.total`（本轮补类型），真正下推需要防抖 + 交互设计。
- `DocumentPreview` 的第二份 fork（contract-review → radar）：后续提到共享位置，两侧引用同一份。
- `personal.read()` 每次工具调用都解析整份 store（含 cachedTenders）：后续拆出 privacy 小结或按 revision 缓存。
- 主进程写确认弹窗的 `confirmAction` 仍是字符串约定：多服务接入时改成结构化 `{label, consequence, target}`。
- 附件内容魔数校验（扩展名与内容一致性）、`tokens.json` 与 `radar.css` 的单一来源问题、`daysLeft` 的 UTC/本地边界。
- 三个 `native/windows-sandbox/bin/*.exe` 在本工作区早已是脏状态，与本次改动无关，不应混入提交。

## 未做 / 后续

- **会话延迟创建**：仍为挂载即建（占槽位 15s）。隐私隔离与 `privacyTransition` 强耦合，改动面大，单列。
- **今日摘要 / 来源健康卡片**（`getDigest`/`getSourceHealth` 已有客户端）：产品价值待定。
- 原文页内搜索、引用跳转、反馈已提交态。
