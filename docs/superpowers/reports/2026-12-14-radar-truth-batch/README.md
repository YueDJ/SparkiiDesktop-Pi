# 商机详情页「说真话 + 不丢数据」批（客户端）

- 2026-12-14｜base `main` `6a924063`｜本 PR 只改客户端（renderer + connectors 归一化层），未动平台侧、未改详情页信息架构。
- 真机数据来源说明见文末「证据边界」：本机数据副本的平台票已失效（`platformStatus.state = loggedOut`），
  真机截图是「真实 Electron 主进程 + 构建产物 + 盘点报告抓到的平台真实回包」的离线回放（`scripts/replay-radar-truth.mjs`）。

## 四条：改前 → 改后

1. **「额度已用完」是假的**：改前 `used >= limit` 本地推算（本租户 `0/0` 恒真，平台实际 200）；
   改后客户端不推算——`limit<=0`、负值、缺字段一律当“未知”，按钮照常可点、照常发请求，只有平台回
   `QUOTA_EXCEEDED` 才说额度，并把「每人每日次数 / 每月 token / 每月成本 / 今日正文抓取」四档拆开、写清重置口径
   （`model.ts analysisQuota/quotaWarning/quotaFailureCopy`，确认框只写“本次消耗的是哪一档”）。
2. **「网络连接中断」不再当兜底**：改前超时/取消/空码/未知码全落 `TRANSPORT_ERROR`，文案写成网络诊断、`ABORTED` 直接印英文；
   改后 `describeFailure` 按六类说人话并标 `retryable`——超时（含时限秒数，可重试）/ 取消（不是错误）/
   断网连不上平台 / 平台 5xx（带 `HTTP 5xx` + 码，可重试）/ 鉴权失效（去登录）/ 未知（`未知错误 + 诊断 id`，**文案里没有“网络”**）。
3. **时间线不丢事件、不合并成一句话**：改前 `detail:"[]"`（真机 84 条）与 JSON map（2 条）整条丢弃，99 条分析事件统一改写成
   「生成 / 重算详评」，认领人拼成 `<uuid>认领`，`v1` 不知是什么版本；改后空数组照样出事件行（`未变更`），
   `changes` 中文句子逐条直出，分析事件保留平台标题 + 成败（`生成quick分析 · 失败`），认领人用 `claim.userName`
   （缺就 `某成员`，UUID 只进 `title`），版本号一律写成「公告版本 vN」/ tab 徽标 `· v1` + `团队详评的版本 v1`。
4. **首屏不把已知数据“优化”掉**：改前 7 维分因 `reason:""` 整项丢弃、无「谁在跟」、截止是原始 ISO、原文缺失写“可能只包含部分内容”；
   改后维度优先用平台 `label`（`15/25` 照样显示）、新增「谁在跟」（认领人/跟进状态/最近动作）、
   截止写「还剩 N 天（MM-DD HH:mm）」且 ISO 留在 `title`、原文缺失只写可验证判据（未抓取 / 附件解析失败 / 只有公告正文）。

## 断言（`apps/desktop/test/tender-radar-truth.test.tsx`，20 条）

- 额度：`limit=0` 不产生警告、按钮可点；点确认后 **POST `/v1/tenders/{id}/analyses` 真的发出**（fake transport 记录），
  429 + `QUOTA_EXCEEDED` 后横幅含「每人每日团队详评次数」「01-01 00:00」且不含“网络”。
- 错误：六类各一条 → 文案 + `retryable`；`describeFailure(未知)` 断言字符串不含“网络”；`ABORTED` 不再原样漏出。
- 时间线：空数组 `未变更` / `生成quick分析 · 已完成` + `生成detail分析 · 失败` / 认领人名 / 无名字时 `某成员` + id 进 `title`。
- 首屏：4 维（真机 7 维同源）`reason:""` 仍渲染 label + score/max；截止「还剩 N 天（…）」+ ISO title；「谁在跟」三行；原文判据。
- 反向验证（临时把实现改回旧行为再跑，全部变红）：额度语义、未知→网络、JSON detail 丢行、分析/认领改写、维度丢 label。

## 真机截图（`docs/superpowers/reports/2026-12-14-radar-truth-batch/shots/`）

- `02-c5c89705-team-failure.png`：`tender=c5c89705…` 团队详评「平台记录：生成detail分析 · 失败（平台没有给出失败原因）」。
- `03-c5c89705-timeline.png` / `timeline-c5c89705.txt`：3 条事件一条不少（`公告版本 v1 / 未变更`、`生成detail分析 · 失败`、`生成quick分析 · 已完成`）。
- `05-1541667604-timeline.png`：正常商机时间线（`某成员认领商机` + `生成quick分析 · 已完成` + `公告版本 v1`），
  认领人 UUID 只在 `title`（`认领人 id：c9fae8f3…（平台没有下发显示名）`）。
- `06/07-fa3b9b1f-*.png`：7 维分（`15/25`…）、「谁在跟」、「还剩 23 天（01-06 00:00）」+ ISO title。

## 证据边界（必须知道）

- 平台登录态：本机 `SparkiiDesktop/data` 与盘点副本的 `settings.platform` 都停在 `lastLoginAt 2026-12-12`，
  `platformStatus.state = loggedOut`（`skippedLoginAt 2026-12-14`），没有可用账号 → **无法对生产平台重跑真机**。
  回放脚本把 `evidence/*.json`（84 条列表、详情、timeline、document、analysis、usage）当数据源，走真实主进程/IPC/渲染。
- `tender=0244e58a…` 已不在平台可见列表（现网 84 条里没有它，`band=reject` 且被评分补跑刷出可见集合），
  抓包也没有它的失败现场；本批用的是同形态样本 `c5c89705`（`生成detail分析 · failed`）。
- 78 条时间线的抓包只记了 `kind/title/detail`（没有 `occurredAt`），所以回放截图里那几条不显示时间（客户端不再印“—”）。
- 认领人显示名的真样本不在抓包里（所有 `claim` 都缺失），截图证明的是“UUID 不进标题、显示某成员 + id 进 title”。

## 仍留给视觉重做（本 PR 不做）

首屏信息架构与九入口排序（按 UIUX 稿）、`partial/warnings` 原因码、错误码归一与每日次数查询、`originalStatus` 枚举、
同类中标聚合、开标时间——都等 owner 批平台两件事后另派。
