# 真机验收：导入的「进行中 / >8s / 失败 / 已导入」四态（PR-3）

基 `5a0028b3`（main），本 worktree。mock 平台传输 + mock 票；写盘只落在
`<worktree>/.e2e/`（`app.getPath('documents')` 被探针重定向），没碰
`C:/Users/YDJ/Documents/Sparkii`，也没碰任何真实数据目录。

## 1. 为什么要一个探针

导入本身在本机是「秒回」的：正常路径下 `正在建项目…` 与 `>8s` 两帧都来不及截。
`probes/pr3-state-control.cjs`（Electron `-r`，只在本验收目录里，产品代码零改动）
包住主进程的 `sparkii:openAgentWithContext` 处理器，按控制文件逐次决定：

```json
{ "mode": "pass" }                                   // 原样透传
{ "mode": "delay", "delayMs": 9500 }                  // 先等 9.5s，再走真处理器
{ "mode": "deny", "code": "TARGET_DENIED", "requestId": "req-pr3-evidence" }
```

`delay` 发生在**真处理器之前**，所以项目仍在等待结束时才落盘、`agent-context-opened`
也在那时才发——雷达在整个 9.5s 里都停在槽位上，这正是用户要看见的过程。
`deny` 返回与平台闸门同形的信封（`{ ok:false, error:{ code, message, requestId } }`）。
同一个探针还从主进程侧记录 `agent-context-opened` 的发送次数，用来验「一次导入只导航一次」。

## 2. 四态截图

| 态 | 截图 | 槽位事实（同一台机器实测） |
|---|---|---|
| 进行中 | `shots/1-working.png` | `data-state=working`，`正在建项目…`，点击后 **461ms** 采样，文本非空 |
| > 8s | `shots/2-parsing.png` | `正在解析附件，可能要几十秒…` + `[去标书写作]`，**8082ms** 出现（阈值 8000） |
| F5 平台拒绝 | `shots/3-f5.png` | 行内决策卡：`平台拒绝了这个商机的导入：不在你的团队可见范围内。` / `导入被拒绝，项目没有建成。` + `[看原因]` |
| 已导入 | `shots/4-imported.png` | `已导入 · 打开标书项目` + 次行 `项目：[演示] 某写字楼商用净水租赁 · 待确认信息` |

附：`shots/5-f5-reason.png`（`[看原因]` 的详情弹窗：原始码 `TARGET_DENIED` + 请求 id
`req-pr3-evidence`）、`shots/6-after-landing.png`（真落地到标书写作准备阶段，立项卡顶部是
静态来源行 `来源：招标雷达 · 12-13 14:36 导入`，**没有 toast**）。

## 3. 19 条断言（`logs`/`evidence.json`，全 PASS）

```
PASS idle cell says 导入到标书写作
PASS F5: inline decision card (渠道 1)
PASS F5: copy comes from the code table
PASS F5: no [重新连接]
PASS F5: no "已导入" in the cell
PASS F5: no 网络连接中断
PASS F5: [看原因] is offered
PASS F5: dialog shows raw code + request id
PASS 进行中: slot text is non-empty (no blank frame)
PASS 进行中: first frame is 正在建项目…
PASS > 8s: slot switches to the parsing sentence
PASS > 8s: the wait is >= 8000ms
PASS > 8s: [去标书写作] is offered
PASS import landed in bid-writing setup stage
PASS 已导入: slot says 已导入 · 打开标书项目
PASS 已导入: no toast in the radar surface
PASS two import attempts in this run (one denial, one delayed success)
PASS one import → exactly one agent-context-opened
PASS zero native dialogs (no confirmation box introduced)
```

最后两条的数：主进程侧只看到 **1** 次 `agent-context-opened`（延迟成功那一次；被拒绝的
那次没有），原生对话框日志为**空**——全程 0 次确认框。

## 4. 与设计契约的对应

- 按钮那一格是独立 prop（方案 §5.7 的 **(b)**）：`radar-detail.tsx` 的 `DetailActions`
  不再有 `createBid` / `openBidAvailable`，改成 `bidSlot?: ReactNode`，由详情页渲染、
  雷达 surface 传入（`BidImportSlot`）——导入态只有 `useBidImport` 一个主人。
- 渠道 2 的定高槽位：`BID_SLOT_HEIGHT = 32px`（= `.btn` 高度），单测记录三个采样点的
  容器高度只有一个值；本页两张进行中截图的行高也一致（`3-f5` 的决策卡是有意变高）。
- 渠道 1 / 3+4 的分配：F1、F3、F5 = 行内决策卡；F2 = toast + 详情弹窗；F4 = 模态。
  文案全部来自 `bid-import.ts` 的码表，未知码兜底 F5（`[看原因]` 保留原始码），
  UI 不拼英文、不借「网络连接中断」。

## 5. 复现

```sh
pnpm --filter @sparkii/desktop build:main && pnpm --filter @sparkii/desktop build:renderer
node docs/verification/2026-12-13-bid-import-pr3-states/probes/run-pr3-states.mjs
# 断言 + 时间线 + 调用日志：.evidence/bid-import-pr3-states/{evidence.json,import-calls.log}
```

顺序说明：mock 的雷达目录里只有 1 条团队商机（其余都是本地商机，没有导入格），
所以 F5 先在同一商机上跑（被拒绝不落任何盘），再 reload 把格子复位，然后跑延迟成功。
