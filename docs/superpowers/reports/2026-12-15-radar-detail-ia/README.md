# 商机详情 · 首屏按「决策页」重排（信息架构落地）

- 2026-12-15｜base `main@05a8da25`（开工前确认 origin/main 未前进）｜分支 `YueDJ/radar-detail-ia`
- 只改首屏信息架构与渲染层：数据层读法（`/document`、`/similar`、`/usage`）与契约一字未动。
- 设计依据：`radar-detail-decision/…/2026-12-12-radar-detail-decision.md`（+.html + shots）；现状盘点：`radar-detail-inventory/…/2026-12-14-radar-detail-inventory/README.md`。

## 一、三问各落在哪个组件（`surface/components/radar-detail.tsx`）

| 问 | 组件 | 内容来源（纯函数在 `surface/model.ts`） |
| --- | --- | --- |
| 值不值得跟 | `FactStrip` + `judgement`（`DecisionBar` + `FitPanel`） | `factStripOf`（五格事实条）、`decisionOf`（一句判断）、`score.dimensions[]`（维度条 label+score/max）、`deadlineState` / `page.total`（三个数字：匹配度/距截止/同类中标） |
| 能不能跟 | `RiskPanel` | `riskItemsOf`：`score.blockers[]`、`score.risks[]`、`hasBidFile` × 附件四象限、`partialNotice` 的 `warnings`（含 `skipped_budget`）、已加载的 `document.status`（missing/outdated） |
| 下一步做什么 | `next-card`（右栏顶部；≤1060 容器变底部常驻条）＋ `WhoFollows` ＋ `Shortcuts` | `nextStepReason`（一句「为什么是它」）、`followersOf`（认领人/状态/最近动作）、导入态来自 surface 的 `useBidImport`（只读） |
| 二屏 | 原 tab 列表未改（`tabsFor` 与断言都不动） | 平台评分理由、团队详评全文、原文、附件、相似案例、时间线折叠、批注 |

事实条的未知格一律 `—`（title 写清「平台未提供 / 未录入」）；`投标截止` 是 `还剩 N 天（MM-DD HH:mm）`、ISO 进 title；`匹配度` 保留旧口径 `N / 100` 并与档位同格。

## 二、降级了哪几块（不猜、不拿近似字段顶替）

1. **资质对标整块不出**：平台没有 `qualification.required[]` 端点，也没有「资质对标：平台未提供」这类占位句；`test/tender-radar-detail-ia.test.tsx` 钉住「该块不出现且不报错」。
2. **三条依据**：只认维度 `reason`；真机 7/7 维 `reason` 为空 → 首屏不出依据行，维度仍逐条出分。不标「来源直达原文」（`evidence[]` 恒空）。
3. **同类中标**：只读 `page.total` + `items[0]`；接口未开放时写「平台未开放」，不写 `0 条`。为让首屏数字成立，`/similar` 改为进详情读一次（仍是一次读、无分页改动）。
4. **原文/附件缺口**：`hasBidFile` 缺失（真机 6/6 样本都没下发）时不出任何断言；三象限矛盾时把两边都说出来。
5. **首屏不预取 `/document`**：原文状态只在用户读过原文后进入缺口列表（多打一次读会把「打开原文 tab 只读一次」的既有断言弄红）。首屏的「平台没有标书文件」由 `hasBidFile` 覆盖。

## 三、与设计稿的 3 处差异及理由

1. **判断区没有「三条依据」**（设计稿有三条带来源标签）——真机维度 `reason` 与 `evidence[]` 全空；平台 `score.reasons` 的长句下沉到二屏「平台评分理由」，首屏只留一行「N 条…在二屏」。理由：宁缺不凑，且长句会把风险与缺口顶出首屏。
2. **风险与缺口只有平台真给的判据**（设计稿两条示例依赖 `qualification` + `buyerProfile`）——这两个字段平台都没有；现在出的是平台 `risks`/`blockers`、附件四象限与详评 warnings。判据为空时写「没有判据，不是没有风险」，不写「暂未发现风险」。
3. **1024 底部条是两行、右侧留 132px**（设计稿一行两按钮、无 FAB）——导出简报是既有功能不能删，所以次级行放「生成详评 / 导出简报」；右下角常驻聊天 FAB（`right:16/bottom:16/z-index:21`）会盖住条右端，故留 132px 且正文让位 188px。另：设计稿头部有「放弃 / 认领并跟进」，这里按「同一动作只出现一次」把头部动作全部收进右栏，头部只留身份与出处。

## 四、验收数据（`shots/measurements.json`，真机 1440×900 / 1024×768）

- 1440：事实条 236–300、判断区 316–700、风险与缺口 716–、右栏「下一步」316–549、「谁在跟」545–762——全部在 y<872 内；横向溢出 `0`。
- 1024：单栏（判断区在前、右栏置后）；`.next-card` `position:fixed`、`bottom:28`；`.report-wrap` `padding-bottom:188px`；滚到底时最后一块正文底边比条顶**高 172px**（不遮挡）；横向溢出 `0`。窄形态只由 `@container (max-width:1060px)` 表达，组件里没有 `matchMedia/innerWidth`。
- 深色：同一屏 `html.dark`，token 全走 `packages/theme`（`surface-token-drift` 24 条全绿）。
- 截图：`01-full-1440-light.png`（完整态）/ `02-missing-1440-light.png`（无原文+无资质）/ `03-full-1024-light.png` / `04-full-1440-dark.png` / `compare-1440-full.png`、`compare-1024-full.png`（与设计稿并排）。

## 五、测试与复跑

- 单测：`apps/desktop/test/tender-radar-detail-ia.test.tsx`（11 条）钉住三问：事实条未知写「—」、维度 `reason` 空仍渲染、无 `qualification` 不出现且不报错、1024 底部条不遮挡正文（断点块 + 让位数字）、同一动作只出现一次。
- 既有套件：`tender-radar-*` 38 文件 593 条全绿，**未改任何既有断言**；`pnpm -r typecheck` 0 错；`eslint` 0 error。
- 全仓 `vitest run` 只余 3 条与本批无关的环境失败（本机装了 pi 技能/web 工具、性能闸门在负载下超 30ms），已在**未改动的 base** 上复现同样 3 条。
- 真机复跑：`node scripts/replay-decision-ia.mjs`（离线回放；平台侧是本地替身，回包体是盘点抓到的真回包；唯一推导处：给 `fa3b9b1f` 的详情补上 `analysisSummary`，指向真机生成的那份 `215d6be2…` 详评——抓详情时这一步还没发生）。只读，不认领、不生成、不改状态。

## 六、二次收尾（2026-12-15 晚，已合 main `2d82c9d7` 之后）

1. **附件段头有序有量**：`documentGroups` 给每个附件组 `ordinal`（按段头出现顺序，含不在 `attachments[]` 里的），
   段头统一是 `附件 N · M 页`；平台没给 `pageCount` 就只写 `附件 N`（不写「0 页」，也不自己数页）。
   以前多个附件都不在 `attachments[]` 里时，每条段头都只写「附件」，读不出哪份是哪份。
   真机确认：`fa3b9b1f` 的原文段头是 `附件 1 · 6 页`（`live/02-original-structured-1440.png`）。
   注意：这条改了 3 处既有断言（`tender-radar-document.test.tsx` 的段头文案/`· N 页` 格式与
   「不在列表里也不编号」那条用例的标题）——是**owner 指定的显示格式变更**，不是为了让红变绿而放宽。
2. **1024 底部常驻条压到 106px**（原 116px）：主动作一行、次要动作一行（26px 高按钮）、
   「为什么是它」不再占行（整条 card 的 `title` 带着它），额度行保留。窄形态断点、让位 188px 不变。
   压不到更矮的原因：那 4 个入口都是必须的（认领 / 导入 / 生成详评 / 导出简报），再压只能牺牲命中高度。
3. **真机只读复验**：桌面端登录态（`state=live`）下打开真团队商机 `fa3b9b1f` 走完三问 → 原文 → 同类中标，
   9 条平台请求全 GET、写动作 0；截图与逐项说明见 `live/README.md` 与 `live/live.json`。
   复跑：`node scripts/live-verify-decision-ia.mjs`（真主进程 + 真平台；数据目录用本工作区副本，
   `Local State` 必须一起拷，否则 DPAPI 解不开 → `loggedOut`）。
