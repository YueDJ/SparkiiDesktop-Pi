# 团队详评生成进度：系统级状态归属与恢复设计（计划 v2：已并入架构评审 R1–R5）

Item: 266（泸州老窖 2027–2029 直饮水机租赁服务，进度离开再回来归零）
日期: 2026-12-16
范围: SparkiiDesktop-Pi（renderer tender-radar surface + 主进程 external-service SSE 传输 + 测试）。平台侧本轮不改（现有 `/status` + SSE 当前快照已足够恢复）。

## 1. 现象与根因（只读调研已证实，详见 work-specs/2026-12-16-analysis-progress-investigation.md）

owner 在泸州老窖商机点「生成团队详评」（较慢），切到其他商机再回来，进度直接变 0%。

根因不是平台丢进度，是客户端把任务状态放错层：
1. 进度只存在详情选择作用域的局部 state（`surface/index.tsx:161-162` 的 `analysis`/`progress`），切换商机/返回列表/刷新详情 effect 开头无条件 `setAnalysis(null); setProgress(null)`（`:551-552`、`clearSelected :544-550`、`openItem :712-720`）。
2. 重进详情只做 `GET /v1/tenders/:id` + `GET /v1/analyses/:id`（`:561-575`），**不查 `/status`、不重订阅 SSE**；只要 `GET analysis` 的 status 是 queued/running，就凭空构造 `{stage:'queued', progress:0, updatedAt: createdAt}`（`:575`）写进 progress —— 服务端真实 progress/stage/updatedAt 被丢弃；渲染层把 running+0 画成「0%」（`radar-detail.tsx:745-774`）。
3. SSE 订阅生命周期绑在 `generate()` 调用与当前 `selected` 上：切商机递增 `selectionEpochRef` 让循环 return 并 abort 唯一 `generationControllerRef`（`:714-716,805-846`）；断线回退轮询也只活在 `generate()` 内；离开期间没有任何订阅/恢复。
4. 终态恢复缺失：重进时 `failed/cancelled` 不映射 progress；`GET /analyses/:id` 不含 error（只有 `/status` 有），会显示空报告而不是失败/取消横幅。
5. 主进程 SSE 整条流被 `AbortSignal.timeout(config.timeoutMs)`（本机 120s，默认 30s）掐断（`external-service.ts:883`），最多重连 3 次后失败（`:849-874`），长任务每 ~2 分钟断流。
6. 平台契约缺口（本轮不阻塞）：SSE 无 `Last-Event-ID` 重放但新订阅立即发当前快照（`SparkiiRAG/internal/radar/desktop/analyses.go:440-472`）、`GET /v1/analyses/:id/status` 返回真实 `progressJSON`（`analyses.go:195-219,413-424`）、`analysisSummary` 在列表/详情都带；缺 `runId/attempt`（同版本重新生成复用同一 job id）、`progressJSON` 未返回 `queuePosition/etaSeconds/etaEstimated`、`GET /analysis` 无进度/错误。

## 2. 设计目标与原则

- **服务端是持久真相源**：`GET /v1/tenders/:id.analysisSummary` + `GET /v1/analyses/:id/status` + SSE 连接即发的当前快照 + `GET /v1/analyses/:id`（报告）。
- **客户端 UI 状态跨详情/切商机存活**：任务进度按商机/分析任务常驻在 surface 级 store，不随详情组件卸载、切换商机、返回列表、刷新详情而清空。
- **未知不冒充 0%**：没有同步到真实进度时显示「正在同步进度…」，不显示 0% 进度条；同一次 run 内进度只增不减，恢复/重连/轮询/乱序响应都不能把已知进度打回 0。
- **终态吸收**：succeeded/failed/cancelled 是终态；只有明确的新 run（重新生成）才可重置进度；终态附带正确落位（报告/失败原因/已取消横幅）。
- **不改平台也能修好**：用现有 `/status` + SSE 快照恢复；平台补 `runId/attempt`、queue/eta、更细阶段作为后续契约升级（不在本 PR 阻塞）。

## 3. 架构：方案 A（renderer surface store + 独立订阅监管器）+ 主进程 SSE 修复

### 3.1 AnalysisTaskStore（新增模块，renderer surface 级）
- 新文件建议 `apps/desktop/agents/tender-radar/surface/analysis-task-store.ts`（可拆 reducer/supervisor）。
- 在 `TenderRadarSurface`（`surface/index.tsx`）顶层创建/持有一个 store 实例（`useRef` 或模块工厂）；**不**放在详情分支内。surface 卸载（切去标书写作/整页刷新/应用重开）后实例销毁，重进时按 §3.3 从服务端重建。
- 数据结构（按 `tenderId` 索引；内部带 `analysisId`、`runEpoch`、`tenderVersion`）：
  ```
  TaskEntry = {
    tenderId, analysisId, tenderVersion,
    runEpoch: number,                 // 同一 analysisId 的一次「重新生成」= 新 epoch
    status: 'hydrating' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled',
    stage?: string, progress?: number | null, updatedAt?: string,
    message?, queuePosition?, etaSeconds?, etaEstimated?,
    error?: { code?: string; message?: string },
    report?: Analysis | null,
    phase: 'hydrating' | 'live' | 'reconnecting' | 'polling' | 'terminal',
    lastSyncedAt?: string,
    /**
     * 同 run 进度单调合并（v2 修正 R1）：
     *  - 每个异步入参（/status、getAnalysis、SSE 订阅、cancel/create）在**发起时**捕获 requestEpoch=entry.runEpoch
     *    与 entry revision；回包/事件与当前 entry 不一致（旧 epoch/旧 revision/不同 tenderId/analysisId）直接丢弃，
     *    不得靠秒级 updatedAt 判别新旧（平台 updatedAt 为 RFC3339 秒精度）：
     *  - 同 epoch 非终态：status 只能按 queued→running 推进；progress 取 max(已知, 新值)，缺字段保留旧值；
     *    updatedAt 仅作辅助，绝不因旧快照把进度调低；
     *  - 终态吸收只限同一 epoch 的迟到/乱序事件；终态合并允许 status 变为终态即使 progress 更小
     *    （progress 取 max 不得阻止终态状态转移）；failed/cancelled 后同 epoch 的 queued/running 忽略；
     *  - **新鲜权威读数**（hydrate 新发的 /status，或新建立 SSE 的首帧快照）若同 analysisId 从终态变为
     *    queued/running → 识别为服务端新 run（平台唯一合法路径是 RequeueJob），递增 runEpoch、清旧 report/error；
     *  - beginNewRun 也可由本客户端显式生成/重新生成成功触发（仅当确认新 run，见 §3.4）；
     *    cancel/create 响应同样按捕获 epoch 合并，旧 epoch 回包丢弃；
     *  - 任何 mergeSnapshot/hydrate 入口都不得把 undefined/缺失写回 0；
     *  - cancelled 快照携带的 error.message='canceled' 不展示为失败原因；
     *  - report 只有在 report.status === 'succeeded' 且 analysisMatchesTarget(report, fresh detail) 时才 attach（store 内置校验）。
     *  - store 只跟踪团队商机（!isPrivate），不进 personal store / session history / buildViewSnapshot / 模型上下文；
     *    报告不常驻全部 entry：仅保留当前 selected 报告或 LRU 上限，hydrate 时按新鲜终态重取。
     */
  }
  ```
- `progress: undefined` = 未知（UI 不画百分比/0%）；`progress: 0` 只能是服务端真实返回的 0（例如 queued 或刚开始）且 UI 按 queued/running 规则渲染。
- Store 暴露订阅接口给 React（`useSyncExternalStore` 或现有状态桥接）；action：
  - `beginHydrate(tenderId)` / `hydrateFromSummary(tenderId, analysisSummary)`
  - `mergeStatusSnapshot(snapshot, {runEpoch?})`
  - `beginNewRun(tenderId, created)`（仅 generate 提交成功后）
  - `attachReport(tenderId, report)` / `markReportNeeded(tenderId)`
  - `cancelRequested(tenderId, snapshot?)`
  - `release(tenderId?)` / `dispose()`（surface 卸载时 abort 该 store 的所有订阅）
- 取消/生成按钮状态由 entry 驱动：`hydrating/queued/running` 时生成按钮禁用；不再用 `hasDetail` 判断是否有活跃任务。终态 failed/cancelled 的重试要符合平台要求（`force` 语义按调研 §2.6 修正/写清，避免 force=false 重试永远返回 failed job）。

### 3.2 AnalysisSubscriptionSupervisor（同一 store 模块内或独立文件）
- 每个活跃 entry 至多一个 active 订阅 **或** 一个轮询（单飞；不允许 SSE+轮询双跑、不放大主进程重试）。
- 订阅循环（v2 修正 R2/R3）：
  1. `subscribeAnalysisEvents(analysisId)` 发起时捕获 runEpoch；收到事件校验 `analysisId/tenderId` 与 runEpoch 后 `mergeStatusSnapshot`；记录 `lastEventAt`；
  2. 终态事件 → `attachReport`（succeeded 时取 `GET /analyses/:id`，store 校验 `report.status==='succeeded'` + `analysisMatchesTarget`（用新鲜 detail），失败/取消用 status.error）→ 结束订阅、phase='terminal'；
  3. **Stall watchdog**：平台 SSE 无 heartbeat、仅在状态值变化时发字节（report 85% 可能静默数分钟）。phase='live' 时若 `now - lastEventAt > STALL_MS`（约 10–15s，可配）→ 主动 `GET /v1/analyses/:id/status` 对账（不显示 0%）；连续对账无进展/失败 → 中止当前订阅并按退避重新订阅（新订阅立即拿当前快照）；合法长静默不得误判失败、不得丢进度；
  4. SSE 抛错/断流/超时 → **保留现有 progress/stage/status**，phase='reconnecting'；单飞去恢复：先 `/status` 对账，再按退避重连或转为轮询（与主进程 `runSubscription` 的 3 次重连不重复放大：supervisor 每次恢复 attempt 最多启动一次订阅，等它结束/失败后再调度下一次）；
  5. 轮询**不设会导致永久放弃的 90 次上限**：活跃 entry 用退避轮询直到终态或 surface dispose/取消（后续可降频慢轮询，但必须可恢复）；拿到快照 merge 单调合并，phase 回 live/polling；轮询/网络错误**绝不**把 entry 标 failed（终态只信服务端 status）；
  6. hydrate `/status` 失败（网络/500/超时）→ 保留已知进度，phase 给可重试状态（hydrating-error/polling），UI 给「读取进度失败，重试」；404/403/版本冲突 → 清 entry/abort 订阅并按错误提示，不永久 hydrating；
  7. 切商机/返回列表/详情刷新**不 abort** 订阅、不清 entry；只有终态、用户取消成功、surface 卸载或 dispose 才中止（并清所有 timer/订阅，无泄漏）；后台 entry 断线不全局刷 toast，用 entry.phase 旁注；
  8. 渲染层整页 reload/导航：主进程补清理旧 sender 订阅（现 `ipc.ts:1455-1466` 只覆盖 window closed/render-process-gone），防订阅泄漏。
- 取消（v2）：per-entry cancel pending（不再单个全局 ref），结果按 tenderId/analysisId 落到对应 entry（不依赖当前 selected）；取消成功合并返回快照为 cancelled、abort 该 entry 订阅/轮询；只影响目标商机，不影响其他商机订阅。

### 3.3 进入详情/重进/重开的恢复流（hydrate，v2 修正 R1/R3）
详情选择 effect 不再 `setAnalysis(null); setProgress(null)`：
1. 立即按 store 中该 `tenderId` 的 entry 渲染（有就显示已有进度/报告/横幅，不清空）。
2. `GET /v1/tenders/:id`（现有刷新详情）拿最新 `analysisSummary`（**新鲜 detail 为当前版本权威**）；若有 `analysisId`：
   - 无 entry 或 analysisId 变化、或 summary 缺失但 store 有旧 entry → 先 abort 旧订阅/丢弃旧 entry（版本 bump/job 被删/new version）→ 建新 entry：`status='hydrating'`、`phase='hydrating'`、`progress` 未设 → UI 显示「正在同步分析进度…」（不显示 0%/排队中）；从 summary 带入 status/version 仅判断活跃，**不**造 progress=0。
   - 调 `GET /v1/analyses/:id/status`（发起时捕获 requestEpoch/revision）取服务端真实快照，按 §3.1 规则 merge；**以 `/status` 为准**（summary 说活跃但 status 已终态时不订阅/不显示排队）；拿到真实 queued/running 后 ensure 订阅。
   - 若 status 已 succeeded：始终重取 `GET /v1/analyses/:id`（不要永久信任缓存旧报告），store 校验 `report.status==='succeeded'` + `analysisMatchesTarget(report, fresh detail)` 后 attach；重取失败保留旧报告并提示刷新失败，不清成 0%；
   - 若 failed/cancelled：用 status.error 落失败/取消横幅（cancel 的 error='canceled' 不展示为失败原因），不把空壳/stale `GET analysis` 当报告。
   - 若新鲜权威读数显示同 analysisId 从终态→queued/running → 按 §3.1 识别为新 run（递增 epoch、清旧 report/error）。
3. 若 summary 没有 analysisId：若 store 有旧 entry 则按版本变化清掉/abort；确保不显示生成中。
4. 应用重开/重新登录/surface 卸载重挂：store 为空 → 走同一 hydrate 流（summary→/status→SSE/报告），无需本地持久化；surface 卸载期间不保持订阅，回来 hydrate 对账。
5. hydrate `/status` 网络失败/500/超时：保留已知进度、标可重试状态并退避重试，UI 给「读取进度失败，重试」，绝不永久卡 hydrating；404/403/版本冲突清 entry/abort 订阅并提示。
6. 进入时若已知 entry 活跃且 phase=live，仍做一次 `/status` 对账 + ensure 订阅（幂等，已订阅不重复建）。
7. 终态/新 run 时同步更新 surface 的 `items`/`selected.analysisSummary`（score/status/version）与报告对应关系，保证列表行、导出、chat view snapshot 不陈旧。

### 3.4 生成/重新生成入口（generate，v2 修正 R4）
- 点生成前：若 store 该 tender 已有 `hydrating/queued/running` entry 或 `analysisSummary` 显示活跃，直接复用现有 entry 并 ensure 订阅，**不发新的 POST，不重置进度**。
- **force 具体规则**：用户显式发起的生成/重试/重新生成一律 `force: true`（平台对活跃 job 不重排队不扣费，只对终态 requeue；修复现 `force: item.hasDetail` 在 failed/cancelled+hasDetail=false 时返回旧 failed job 的问题）；`QUOTA_EXCEEDED` 429 不建幽灵 entry，走现有 quota 文案。
- **createAnalysis 结果区分**：若返回已有活跃 job（平台幂等返回同一 job / cached）→ 只合并/复用并 ensure 订阅，不重置进度；只有确认新 run（旧 entry 终态/不存在且返回 queued/running，或显式 force 重生成）才递增 runEpoch、清旧 report/error，并按服务端快照渲染（无 progress 时不显示假 0%）；若返回 `cached/status=failed` 绝不能当新 run。
- **防止重复提交**：加 per-tender `submitting` 状态，按钮禁用条件包含 `submitting || entry active/hydrating || summary 活跃 || busy || quotaBlocked`；generate 入口先查 store/summary 活跃；busy 与任务 active 解耦（generate/cancel 不再用全局 busy 表示任务在跑，避免与批注/认领等写操作互相覆盖）。
- 旧 run 的迟到响应/SSE 以发起时捕获的 runEpoch/revision 丢弃（不靠秒级 updatedAt）。
- 取消：per-entry cancel pending，结果按 tenderId/analysisId 落 entry（不依赖当前 selected）；取消成功中止该 entry 订阅/轮询；不影响其他商机。

### 3.5 UI 文案/渲染（radar-detail.tsx）
- `status='hydrating'` 或 `progress===undefined` 且活跃：显示「正在同步分析进度…」，**不显示 0%/空进度条**。
- `queued`：沿用「排队中」，有 queuePosition/eta 才显示（平台暂未返回则保留缺省说明）。
- `running`：显示真实 `%`；`phase='reconnecting'`/`'polling'` 时保留上次百分比，旁注「实时进度重连中/正在重新获取进度…」，绝不归零。
- `failed`：错误横幅 + 原因（来自 `/status` error）+ 重试；`cancelled`：已取消横幅；`succeeded`：报告正文。
- 生成按钮 disabled 条件改由 entry（active/hydrating）+ busy + quota 驱动，不再依赖 `progress` 是否有值或 `hasDetail` 当活跃判据；`hasDetail` 仅留作已有有效报告相关文案。

### 3.6 主进程 SSE 传输修复（external-service.ts，v2 修正 R2）
- 不能用 `AbortSignal.timeout` 做连接超时（不可清除；且 abort fetch signal 会中止已返回的 body）。改为：手动可 `clearTimeout` 的 connect timer + 专用 `AbortController` 仅包住 fetch 直到拿到 response headers；`finally` 清 timer；读取循环只监听调用方 `signal`（不再监听 timeout signal）；catch 映射先判 `signal.aborted → ABORTED`，再判 connect.signal.aborted → `SSE_TIMEOUT`，最后透传/SSE_IO；生成器 `finally` `await reader.cancel().catch(()=>{})` 释放底层流。
- `timeoutMs` 语义明确为普通请求超时 / SSE 建立连接（等响应头）超时，不是流寿命；在注释/配置说明/测试写清。
- 保持 `runSubscription` 断线重连/退避与 `subscriptionComplete` 终态判据；与 supervisor 单飞协调，不重复放大重试；单次读流失败不把任务标 failed（supervisor 保留进度/重连/轮询）。
- 平台 SSE 无 heartbeat（仅状态变化发字节）→ 由 supervisor stall watchdog 覆盖半开/静默（§3.2 第 3 条）；平台补 heartbeat 列后续项。
- renderer 整页 reload/导航时清理该 sender 的旧主进程订阅（补 `ipc.ts` 清理钩子；现只在 window closed/render-process-gone 清理）。

## 4. 预期涉及文件
- 新增：`apps/desktop/agents/tender-radar/surface/analysis-task-store.ts`（store+reducer；可拆 `analysis-subscription-supervisor.ts`）
- 改：`apps/desktop/agents/tender-radar/surface/index.tsx`（接 store、hydrate、generate/cancel/selection；删局部 progress 假构造/清空；同步 items/selected summary）
- 改：`apps/desktop/agents/tender-radar/surface/components/radar-detail.tsx`（hydrating/reconnecting/终态渲染、按钮禁用依据）
- 改（按需）：`apps/desktop/agents/tender-radar/surface/model.ts`、`api-client.ts`（类型/文案 helper，不改平台协议）
- 改：`apps/desktop/electron/main/external-service.ts`（SSE 连接超时与流分离、reader.cancel、timeoutMs 说明）
- 改：`apps/desktop/electron/main/ipc.ts`（renderer reload/导航清理旧 sender 订阅）
- 测试：新增 `apps/desktop/test/tender-radar-analysis-task-store.test.ts`；扩 `tender-radar-surface.test.tsx`、`tender-radar-queue-and-names.test.tsx`、`ipc.test.ts`/外部服务 SSE 测试；按 §5 矩阵
- 实施 PR 中落库本计划：`docs/superpowers/plans/2026-12-16-analysis-progress-recovery.md`（含 v2 R1–R5）

## 5. 测试矩阵（验收硬要求；含否定式断言）
Reducer/store 单测：
1. 同 run 单调：已知 40 → 乱序 25 快照，仍 40（不得回退）；缺 progress 快照保留 40；相同 updatedAt 取大/终态优先。
2. 终态吸收：succeeded/failed/cancelled 后迟到 running/queued 被忽略；旧 runEpoch 事件丢弃；只有 beginNewRun/新 analysisId 才可重置。
3. 不同 tenderId/analysisId 不串写；迟到旧 run 响应丢弃。
4. queued 不计算百分比；running 用 `/status` 的真实 45/85 显示；undefined 不显示 0%。
5. generate 复用已有活跃 entry，不重置进度、不发新 POST；失败重试 force 语义正确。

Surface 集成测试（mock transport）：
6. **切商机再回**：A running(45) → 切 B → 回 A：立即显示 45（或更新值），不出现 0%/排队中；SSE 订阅保留/重建但不重复；不再次 POST analysis。
7. **list↔detail**：返回列表再点回 A，进度保留；取消/清理只清 selection，不清 store/不 abort 订阅。
8. **刷新详情**：保留已知进度不闪 0%；`/status` 返回更高值则前进。
9. **应用重开/新 surface 实例**：无 store → running(45)（summary 只有 analysisId/status）时先显示 hydrating 文案（非 0%），`/status` 45 → 显示 45，SSE 85→100，完成后报告落位。
10. **重进 failed/cancelled**：显示失败原因/已取消横幅，不显示空报告；已成功显示报告。
11. **断线**：SSE 抛错/超时 → 保留上次百分比 + 重连中/轮询中；恢复快照不归零；终态落位。
12. **并发**：A、B 各自 running，进度独立；取消 B 不影响 A；store 两条 entry。
13. **UI 口径**：hydrating 不给 0% 进度条；active/hydrating 时生成按钮禁用；无活跃分析时不显示生成中。

主进程/SSE 测试：
14. 长连接超过 timeoutMs 不被整条流超时杀死（连接超时与响应流超时分离）；有数据/静默超过 timeout 均不死；**响应头永远不来时连接超时仍触发并映射 SSE_TIMEOUT**；读取中显式 unsubscribe → ABORTED 而非 SSE_TIMEOUT 且释放连接。
15. `subscriptionComplete` 终态结束；断线重连退避；多订阅并存/取消互不影响；renderer reload 清理旧 sender 订阅（若做）。
16. **R5 补齐**：①同 analysisId 终态→queued/running 新 run 发现（fresh `/status`/新订阅首帧）+ 秒级相同 updatedAt 的在途旧响应按发起时 epoch/revision 丢弃；②hydrate 请求失败/404 有重试/清理不永久卡 hydrating，summary=running 但 `/status` 已终态正确落位；③`/status` succeeded 后 `GET /analysis` 返回非 succeeded/版本不匹配不 attach、版本 bump 旧报告不展示、hydrate 已成功重取报告；④>90 次/长任务仍跟踪、网络错误不标 failed、dispose/取消无 timer/订阅泄漏；⑤stall watchdog：SSE 静默 >STALL_MS 触发 `/status` 对账/重订阅，长静默 85% 不丢进度不判失败；⑥同 analysisId 新 run 时旧 SSE 连接先 abort 再 POST（旧事件不落到新 entry）。

否定式断言（删掉修复会退回什么）：
- 恢复/切回/重连后任意组合快照：已知同 run progress 不得下降；0% 不得来自客户端默认值（只能来自服务端真实 0 且 queued/running），hydrating 不画 percent。
- 删掉 store/恢复逻辑而回到「重进构造 progress:0」时，第 6/7/8/9 条测试必须红；删掉 SSE 连接/流超时分离时第 14 条测试必须红；删掉 stall watchdog 时第 16⑤ 条必须红。
- 全部测试名与红/绿证据写进实施报告。

## 6. 校验与验证
- `pnpm -r typecheck`；相关 vitest（按 ≤4 suite/批）；CI 必须绿。
- 实施后审核（只读）通过后合 main；真机验证（dev 构建，owner 登录态）：在一条商机上点生成 → 切其他商机/返回列表/再回来/刷新详情，确认显示真实进度（不归零）并继续前进；日志可见 `/status` 查询/重新订阅，无重复 POST；如应用重开可复验则确认从 `/status` 恢复。生成真实详评会花额度（参考约 ¥0.436/次、dailyAnalysis limit=0 不限），真机验证前先确认可接受的样本/是否由 owner 复验。

## 6.1 架构评审记录（2026-12-16）
- 首轮结论：**PASS with required edits**（R1–R5 已并入本 v2）：R1 终态吸收与同 analysisId 新 run/迟到响应（request epoch/revision、fresh /status 终态→活跃判新 run、attachReport 校验 succeeded+版本）；R2 SSE 连接超时用手动 timer+专用 AbortController、平台无 heartbeat 加 supervisor stall watchdog、reload 清理旧订阅；R3 长任务轮询不设永久上限、网络错误不标 failed、hydrate 失败可重试/404 清理；R4 显式生成/重试/重新生成一律 force=true、per-tender submitting、busy 解耦、cancel 按 id 落 entry、终态同步 items/selected summary、隐私/StrictMode/报告缓存；R5 测试补齐（见 §5-16）。
- 完整评审：`work-specs/2026-12-16-analysis-progress-arch-review-result.md`。

## 7. 明确不做（本轮）
- 不改平台任务模型/接口（`runId/attempt`、queue/eta、更细进度阶段、SSE 重放、多用户团队 job 共享语义均记录为后续平台项，不阻塞本次）。
- 不做本地持久化任务缓存（服务端恢复已足够；跨应用重启靠 hydrate）。
- 不把订阅监管器下沉主进程（方案 B 留作跨窗口/多页面增强，语义层可复用同一 reducer）。
- 不重做报告/列表 UI 视觉，只把状态源与进度表达换正确。
