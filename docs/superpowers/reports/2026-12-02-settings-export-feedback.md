# 设置页探活 / 导出反馈 / 采购禁用入口

base `main` @ `3eae33f`（本工作区先 `git fetch` + `rebase origin/main`，`git merge-base --is-ancestor 3eae33f HEAD` 通过）。
修复 commit：`a722ab3` — `fix(desktop): unstick settings probes and make export failures visible`。
对应审计复核 `docs/superpowers/reports/2026-12-02-audit-recheck.md` 的 X2（P1-13）、X5（P2-7）、X6（P2-10），加上派工表 item 15。

## 1. X2 · 探活 reject 后按钮永久忙碌

`SettingsView.tsx` 的 `fetchModels` / `testConnection` 现在都是 `try / catch / finally`：

- reject（IPC 没注册、主进程抛异常）走 `probeFailureText()`，文案进 `info`、进新的行内 `role="alert"`（`data-testid="probe-error"`）、也进错误中心；空消息兜底成「无法连接到主进程，请重试」。
- `finally` 复位 `fetching` / `testing`，按钮立刻可再点（这就是重试）。
- 请求代际 `probeGen`：每次发起 `++`，响应回来先比对代际，不等就直接 return；`switchProvider` 也 `++` 并顺手清掉忙态，所以切服务商之后旧响应写不进 `models` / `connStatus`。

## 2. item 15 · 「测试连接」打的是已保存配置

- 新 `probeTarget()`：地址与 API 类型取**当前表单值**（仅自定义服务商，表单里才有地址），Key 取输入框；输入框为空时传 `null` 而不是 `''`——旧代码传空串，主进程的 `apiKeyOverride ?? keyFor()` 因此永远拿不到已保存的 Key，这正是「新填 Key 也没用 / 已保存 Key 也不认」的根因。
- UI 明说依据：`probe-target-note` 写「测试与拉取按本页的接口地址、API类型与 Key 发起（改完未保存也能测）；Key 留空时使用已保存的 Key」。
- 主进程只加**可选**第三参数 `{ baseUrl?, api? }`（`sparkii:listModels` / `sparkii:testConnection` → `providerProbeTarget`）。不传时逐字保留旧行为：自定义服务商读 settings、内置服务商读运行时目录。没保存过的自定义服务商现在只要带表单地址也能探。
- 协议只多一个可选参数，没有新增 IPC；preload 与 `api-types.ts` 同步签名，`SettingsView` 的 `SettingsApi` 用同一份 `ProviderProbeOverrideInput`。

## 3. X5 · 导出失败无反馈

新增 `apps/desktop/src/surface/export-feedback.tsx`，合同与采购共用，不再各写一份：

- `useExportFeedback(source)`：`idle / busy / ok / error` 四态 + 代际 + `retry()`（重跑上一次的导出任务）+ `dismiss()`（切会话时清掉，连重试任务一起丢，避免往旧会话写文件）。
- 失败文案统一 `exportFailureMessage()`，并先过 `redactSecret()`（`Bearer …`、`sk-…`、`api_key=…` 一律打码），**不把 Key 原文写进界面或错误中心**。
- 同一 hook 里 `useErrors().reportError(...)`：失败进报错中心一条，行内留 `role="alert"` + 「重试」。
- `AgentSurfaceActions.requestExport` 从 `void` 放宽成 `void | Promise<void>`（老实现仍合法），`App.tsx` 的 `requestExport` 不再 `.catch(() => {})`，而是把 reject 与 `approved === false` 都转成 rejection 交回 surface。
- `exportAuditFromDrawer` 的 `.catch(() => {})`（审计抽屉导出）改为 `reportError(exportFailureMessage(e), { source: '审计' })`。
- 两个 surface 的按钮：busy 时禁用并显示「导出中…」，结束后无论成败都恢复；成功给一行「已导出 xxx.docx」。

## 4. X6 · 采购五个禁用入口无原因

`procurement-review/surface/pack.tsx` 的五个入口（计划「从 OA 获取」、`获取对照数据`、「从库存获取」、「从 U8 获取」、在途「从 OA 获取」）现在是：

- 按钮保留 `disabled`，但带 `title`（如「未接入企业 OA（需要管理员配置）」）。
- 行内小字 `SourcePendingNote`：说明**为什么不可用** + **现在该走哪条路**（上传对应导出表），`data-testid="source-pending-*"`。
- 宿主给了 `actions.openSettings` 时附一个「去设置」跳到 `externalServices`（外部服务）pane；没给就不渲染，`actions={}` 的老测试不会崩。

## 5. 测试证据（一次最多两套）

- `settings-view`（20 例）+ `settings`：新 4 例 —— `listModels` reject → `probe-error` 含原因且按钮可再点（点第二次真的又调一次）；`testConnection` reject 同理；断言用表单新地址 `http://10.0.0.9:8000/v1` 时 `testConnection('ollama', null, { baseUrl, api })`；切服务商后旧响应 `stale-model` 不写入。`settings.test.tsx` 里两条旧断言（`('deepseek', '')`）改成 `('deepseek', null, undefined)`，因为空串本身就是这个 bug。
- `contract-surface`（49 例）/ `procurement-surface`（32 例）：合同导出 reject → `role="alert"` 行内原因、错误中心也有一条（包了真 `ErrorProvider`）、按钮可点、点「重试」第二次调用、成功文案；采购导出 reject / 成功各一例；采购五个入口的 title 与行内原因、「去设置」跳 `externalServices`、无 `openSettings` 时不渲染跳转。
- `ipc.test.ts`：`listModels` 带未保存的 `{ baseUrl, api }` 时请求打到新地址、`Authorization` 用已保存的 `sk-stored`；原有「调用方 Key 优先」用例不动仍绿。
- `pnpm -r --if-present run typecheck` 全绿；`shell` / `error-center-shell` / `export-path` / `surface-contract` / `docx-export-format` / `settings-redesign` 一起跑全绿。全量 `vitest run`：3568 passed，失败项与本次无关且**在 pristine HEAD 上同样失败**（`packages/agent-host/test/pi-sdk-host-tools` 期望零工具却拿到 `web_fetch/web_search`、`pi-runtime-pool-skill-isolation` 读到本机 `~/.agents` 技能），另有几条仅在并发满负载时偶发（`session-list`、`runtime-assemble`、`bid-writing-material-import` 单独跑均绿）。未启动 Electron / dev server。

## 6. 我认为还没做对的

1. **主进程仍信任 renderer 给的地址**：`override.baseUrl` 让设置页能探任何主机（SSRF 面与「保存自定义服务商」等价，但没有白名单/协议校验）。真要收口得在主进程校验 scheme + 私网策略。
2. **`approved === false` 也被记成「导出失败」**：用户主动拒绝审批时错误中心会多一条红字。文案能看懂，但语义上它不该算故障。
3. **`ContractSurface`（`onRequestExport()` 无参数）仍然吞掉 payload**：这是只被测试用的旧 shim，本次没动，别的地方接它下载会拿到空 summary。
4. **采购「去设置」只是跳转**，`externalServices` pane 里并没有「OA / 库存 / U8」这三类连接器条目，用户到了那里看不到对应开关。
5. **失败重试不保留用户输入**：导出重试用的是上一次的 payload 快照（报告内容为点击时的那份），点之前改了复核状态不会自动生效。
