# 详评「排队第 N / 预计 X」+ 认领人名字（契约已定，字段未部署也能写）

- 2026-12-16｜base `main@69fdd0d1`（开工前确认 origin/main 未前进）｜分支 `YueDJ/queue-and-names`
- 只消费平台 PR #58 的既有契约，没有新增接口、没有新增轮询：进度仍走原来那条 SSE → 2s 轮询回退。

## 一、改在哪（5 个文件）

| 文件 | 改了什么 |
| --- | --- |
| `packages/connectors/src/tender-radar/types.ts` | `AnalysisProgress` + `queuePosition?/etaSeconds?/etaEstimated?`；`TenderFollowUp` + `ownerName?`；`TenderTimelineItem` + `actorName?`。全部可选：老服务端不乱 |
| `packages/connectors/src/tender-radar/normalize.ts` | `normalizeTimelineItem` 保留 `actorName`（以前不认识的键会被丢掉；空串不留） |
| `apps/desktop/agents/tender-radar/surface/model.ts` | `analysisTiming()`：排队/预计的唯一算术出口（终态、缺失、0/负数/NaN/字符串一律不出句）；`ownerDisplay()`：`followUp.ownerName` → `claim.userName` → 「某成员」+id；`claimActorName(item, actor, actorName)` 先认 `actorName` |
| `surface/components/radar-detail.tsx` | `TeamReport` 进度卡：`queued` 时标题「排队中」+ 一行「排队第 3 位 · 预计约 3 分钟」+「估算中」；不印那枚恒为 85% 的百分比、不画进度条（真机排队态 progress=85，"第 4 步卡住"就是它）；`running` 保留四步 + 百分比 + 行尾预计。字段没来时写「正在排队，平台还没给出队位与预计时间」，不造空壳 |
| `surface/radar.css` | `.progress-timing`（一行事实 + 估算徽标贴行尾） |

四步进度条本身保留；`who-follows` 的「认领人」改走 `ownerDisplay`，时间线「认领商机」改走 `claimActorName(actorName)`。

## 二、四类断言的证据（`apps/desktop/test/tender-radar-queue-and-names.test.tsx` 19 条 + connector 3 条）

1. **排队/预计**：`queued`+`queuePosition=3`+`etaSeconds=180` → `progress-timing` 含「排队第 3 位」「预计约 3 分钟」；`running`+`etaSeconds=120` →「预计约 2 分钟」。
2. **估算标记**：`etaEstimated=true` → `[data-testid=eta-estimated]` 出现；`false`/缺失 → DOM 里没有「估算」二字，也没有这个节点。
3. **终态脏数据**：`analysisTiming({status:succeeded|failed|cancelled, queuePosition:3, etaSeconds:180})` 一律 `{estimated:false}`，DOM 无 `progress-timing`。
4. **空壳**：缺键 / `0` / 负数 / `'3'` / `NaN` → 无 `null`、`undefined`、`NaN`、「排队第 位」、「预计约 0 分钟」；20 秒 → 「预计约 1 分钟」。
5. **名字**：`ownerName=王工` → 认领人格子显示「王工」；缺失 → 「某成员」且 `title` 含 id；`ownerName` 本身是 UUID → 继续用 `claim.userName`/「某成员」；时间线 `actorName=赵工` → 「赵工认领商机」，缺失 → 「某成员」+id 进 title；全程 DOM 无裸 UUID。

**逐组改回旧行为验证会红**（7 个探针，改完即还原）：①去掉排队位 → 1 红；②去掉预计 → 4 红；②估算恒 false → 1 红；③去掉终态拦截 → 3 红；①排队态照印 85% → 1 红；⑤忽略 `ownerName` → 3 红；⑤忽略 `actorName` → 1 红。（探针脚本是一次性的，未入库；结果见本节。）

## 三、真机 / 截图（**这是离线回放，等部署后再验一次真的**）

平台 PR #58 未部署，真回包里没有这五个键，所以按仓库既有做法跑**离线回放**：真主进程 + 真 IPC + dev 构建 renderer，只有「平台那一侧」是本机替身；回包体是盘点抓到的真回包（`radar-detail-inventory/.../evidence/raw-1541667604...json`），**只注入** `followUp.ownerName=王工`、时间线 `actorName=王工`、`queuePosition=3/etaSeconds=180/etaEstimated=true`，别的字节没动。

- `shots/01-names-1440-light.png`：只有名字——「谁在跟」认领人=王工、最近动作「王工认领商机」，无排队无预计、无 UUID。
- `shots/02-queue-1440-light.png`：排队中 +「排队第 3 位 · 预计约 3 分钟」+「估算中」，四步全部未完成、无 85%、无进度条。
- `shots/measurements.json`：DOM 里量到的文案、`data-queue-position=3`、`data-eta-minutes=3`、`emptyShells=[]`、请求清单（写动作只有 `POST /v1/tenders/…/analyses` 到本地替身）。
- 复跑：`node scripts/replay-queue-and-names.mjs`（先 `pnpm --filter @sparkii/desktop build:renderer && build:main`；只读真平台，生成只打在替身上）。

## 四、测试与闸门

- 新增套件全绿；既有 `tender-radar-*` + `packages/connectors/test/tender-radar*` **714 条全绿**（`--maxWorkers=2`），**没有改任何既有断言**。
- `pnpm -r typecheck` 0 错；`eslint` 0 error / 0 warning。
- 全仓 `vitest run --maxWorkers=2`：4834 pass / 3 fail —— 2 条 `packages/agent-host`（本机装了 pi 技能与 web 工具，`getSkills` 返回 `orca-cli…`、`web_fetch/web_search` 泄漏）与 1 条 `tender-radar-bid-import-states` 5s 超时（单独跑 20/20 绿），都与本批无关，base 上同样红。默认并发跑整包时另有一批 5s 超时（本机负载），单独复跑全绿。

## 五、部署后还要验什么

1. 真平台（`state=live`）点「生成团队详评」：`queued` 回包里有 `queuePosition`/`etaSeconds`/`etaEstimated` → 卡片刻度是「排队第 N 位 · 预计约 X 分钟」，`etaEstimated` 为 `false` 时没有「估算中」。
2. 样本 <5 条的那批商机：确认 `etaEstimated=true` 时才有「估算中」，样本够了会自动变 `false`。
3. 终态回包确实**不含**这两个键（若平台带了脏值，界面也必须不显示——已有断言）。
4. `/v1/tenders`、`/v1/tenders/{id}` 的 `followUp.ownerName` 与 `/timeline` 的 `actorName`：查得到昵称显示名字、查不到保持「某成员」+id。
