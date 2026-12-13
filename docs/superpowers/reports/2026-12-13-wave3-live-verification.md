# Wave 3 部署后四条真机联调（2026-12-13）

服务端 `sparkiirag:v1.1.0-d627ec7`（含 `#41`、`/document` 契约、`/similar` 的 `basis`），客户端
`main` = `ec1bc4ad`（含 Wave 3 `91a2c6f8`）。**只看真机/真实回包，fixture 绿不算过。**

| # | 判定 | 用的商机 | 一句话 |
| --- | --- | --- | --- |
| ① 原文分段 | **通过**（两种附件并存的子场景缺数据） | `34da030f` | `structured`：`公告正文` + `附件 1（3 页）`；无「第 N 页」、无「第 0 页」；`查看附件` 跳到附件 tab 并高亮该行 |
| ② 缺口标记 | **无法判定（真机无数据）** | — | 83 条商机只有 12 条有原文，`contentGaps` **12/12 都是 `[]`**；`[]` 那侧的现象已验（不出现「内容缺失」） |
| ③ 真实 `/document` → 第二份 fixture | **通过** | `34da030f` | 新 fixture 落库，`unmapped: []`；组键 `(source, attachmentId)`、`ord` 每组从 1、`pageCount` 附件组 37/37 |
| ④ 中标同行 | **通过** | `179cdc0a` / `47aae7e7` | 「同品类 · 同省 · 金额差距较大」；无百分比/无相关度档位；无 `basis` 卡片只留 tooltip；列表顺序 = 回包顺序 |

> ② 的判定在文末追加节里更新过两次：旧样本 `0244e58a` 进不了可见列表、且那批假数据被平台撤回；
> 换样本 `b16cb1ac` 后**通过**（画在缺口位置 / 处数 2 与「依据」一致 / 无未定位提示）。以下是当时的记录。

## 这些结论成立于什么时刻（结论自带时间戳，漂移可检测）

| 结论 | 成立于 | 当时样本状态 | 复查方式 |
| --- | --- | --- | --- |
| ①③（`34da030f`） | 2026-12-13 10:30–10:32 | `status=ok`，公告 4 chunk + 附件 1（3 页）37 chunk；第二条附件 `parseStatus=failed` | `GET /v1/tenders/34da030f…/document`，看 `pages` 组数 |
| ④（`179cdc0a`/`47aae7e7`） | 2026-12-13 10:31–10:32 | 两条都可见；`179cdc0a` 20 条 award、`47aae7e7` 3 条带 `basis` | `GET …/similar?kind=award`，看 `items[].basis` |
| ②（`b16cb1ac`） | 2026-12-13 18:5x | `status=watch`、`band=watch`、score 50、`privacy=team`、无人认领、5 条验证 chunk | `GET /v1/tenders?limit=100` 里是否还有它；`/document` 的 `contentGaps` 是否仍两条 |
| 写闸真写（`15416676`） | 2026-12-13 18:56:40 认领 / 随即释放 | 无人认领、无正文；只做认领→释放 | `GET /v1/tenders/15416676…` 看 `claim` 是否仍空 |

**为什么写这张表**：今天两次栽在同一件事上——结论没有时间戳，事后没人判断得出它是否还成立。
`0244e58a` 就是例子：选样时它可见，被评分补跑刷成 `reject` 后掉出可见集合，报告却仍然写着"可以验"。
带上时刻与当时状态，漂移就可检测；不带，只能是"当时看着是对的"。

复跑环境：worktree `C:\Users\YDJ\orca\workspaces\SparkiiDesktop-Pi\tuna`，
`pnpm build:renderer` + `pnpm build:main`，Playwright `_electron.launch`（未打包），真实数据目录
`%LOCALAPPDATA%\SparkiiDesktop\data`（沿用应用已有登录，`platformStatus.state=live`，
`features.tenderRadar=true`）。原始 DOM / 日志行 / 回包见
`docs/superpowers/reports/2026-12-13-wave3-live-evidence/dom-and-log.md`。

## ① 原文分段 — `34da030f`（江西省上饶市铅山县农村饮用水安全整治提升工程）

**通过**。`[data-testid=document-body]` 的 `data-shape=structured`，两组，且公告组**不带页码**：

```
group kind=announcement head=公告正文       jump=false blocks=3   (4 条 chunk / paragraph 1,2,3,3 → 连续段落)
group kind=attachment   head=附件 1（3 页） jump=true  blocks=3   att=fbe1036d…
「第 N 页」命中=[]  「第 0 页」=false  「内容缺失」=false
```

- 段头页数来自 chunk 上的 `pageCount=3`（详情 `attachments[]` 里没有 `pageCount`，只有 `parseStatus`），
  没有出现「未知页数」。
- `查看附件` 点完后 `aria-selected` 的 tab 是 `附件`，`[data-testid=attachment-row]` 第一行
  `highlighted="true"`（`fbe1036d` 那条「已解析」），第二行 `false`（`30949fce` 解析失败，没有 chunk，
  所以不进原文）——与详情里两条附件一一对上。
- 第三条分区在另一条真机商机 `d598db33` 上验到：唯一一组
  `kind=attachment_text head=附件文本（未取得文件）`，`data-shape=structured`。
- **没覆盖到的子场景**：这条商机只有 1 个附件有正文（第二个 `parseStatus=failed`）。全量 12 条有原文的
  商机里没有任何一条含 2 个及以上带 chunk 的附件，所以「两个附件正文混在一段 / 页码 1,2,3,1,2,3」
  这个失败形态在现网数据上观测不到；「按 `attachmentId` 分组」只能验到「两个组各按自己的 `ord`」。

物证：`shots/2026-12-13-wave3-live/01-original-structured.png`、
`01-attachment-group-head.png`、`01-jump-to-attachment-highlight.png`、`01-attachment-text-group.png`；
日志 `GET /v1/tenders/34da030f…/document 200 requestId=41ca83a5…`（10:30:41）、
`b98ec8cf…`（10:32:24）。

## ② 缺口标记 — **无法判定：现网没有 `contentGaps` 非空的商机**

按清单要求先找一条 `contentGaps` 非空的商机：**找不到**。`/v1/tenders` 全量 83 条里 71 条
`status=missing`（没有任何 chunk），其余 12 条 `status=ok` 且 `contentGaps` 都是 `[]`
（逐组扫描表：`2026-12-13-wave3-live-evidence/document-scan-12-tenders.csv`）。
因此下面三条**通过侧**判据无法在真机上证伪：缺口画在缺口位置、处数与「依据」的 N 一致、
差额有「另有 N 处未定位」tooltip；「标记全在段尾（退回推连续性老实现）」同样无法观测。

`[]` 那一侧（要求：`contentGaps: []` 的正文里没有任何「内容缺失」字样）**通过**，物证是真实 DOM：

```
[data-testid=evidence-basis] = 「依据：原文未发现缺失」   title=null
[data-doc-gap] 元素数 = 0     正文「内容缺失」=false     [data-testid=partial-badge] 不存在
```

这条 `依据` 文案的成立条件正是「原文已加载 + `contentGaps !== undefined` + 处数 0」——`contentGaps`
字段缺失时客户端只会写「平台原文」（`model.ts:850-852`），不会替平台声称没缺失。

物证：`shots/2026-12-13-wave3-live/02-no-gap-claim.png`；
日志 `GET /v1/tenders/34da030f…/document 200 requestId=b98ec8cf…`。

> 附一条与 ② 相关、但属于**平台侧**的观察（不改代码，交 owner 判断）：商机 `d858c8ad` 的附件组
> 3 条 chunk 的 PDF 页是 `1,2,4`（第 3 页没有任何 chunk），而 `contentGaps` 仍是 `[]`。
> 要么第 3 页本身没有可抽文本，要么缺口检测漏了这个物理跳页；客户端只能照平台发的 `[]` 说。

## ③ 真实 `/document` 回包 → 新增第二份 fixture

**通过**。真实回包落在 `packages/connectors/test/fixtures/tender-document-live-34da030f.json`
（20 KB，41 条 chunk，**只保留响应体**：无请求头、无 Authorization/token；采购人与联系方式已是平台侧
脱敏的 `[REDACTED_CONTACT]` / `[REDACTED_PHONE]`，本文件未再改正文）。取回路径是应用自己的连接器
（`sparkii.connectorRequest('tender-radar', …)`，走主进程 `external-service`，与 UI 点「招标原文」同一条）。

取回通道说明（这条必须写清楚）：平台的 HTTP 不是渲染层发的，是**主进程** `external-service.ts:631`
的 `fetchImpl` 发的，所以渲染层的 CDP `Network` 域**看不到**任何 `/v1/tenders/**` 请求。本次的抓法因此是
「应用自己的连接器返回对象 + 同一次 UI 请求的日志行」两者对同：连接器层拿到的就是主进程解析后交给界面的
那份数据（`responseData()` 对 `application/json` 直接 `json()`，原始字节本来也不保留），并用手点「招标原文」
触发的那次 `external_request`（requestId `41ca83a5…` / `b98ec8cf…`）证明应用自己真的发出过它。

`normalizeDocumentWithReport` 对它的结果：**`unmapped: []`**，`status=ok`，`pages=41`，`contentGaps=[]`；
三件人工核对（都是真值，不是假设）：

| 核对项 | 结果 |
| --- | --- |
| 组键 `(source, attachmentId)` | `announcement/-`（4 条）与 `attachment/fbe1036d560d4e12827b2112dda6d9f0`（37 条） |
| `ord` 每组从 1 | 公告 `1..4`、附件 `1..37`，两组各自连续（不是跨组递增到 41） |
| `pageCount` 组内每条都有 | 附件组 **37/37**，值恒为 `3`；公告组按契约不带（`0/4`） |

补充真值：附件的 `page` 是 PDF 页 `1,2,3`，`ord` 是 chunk 序号 `1..37`——两者不能互相推导。
**没覆盖到**：这条回包只有 1 个附件组，所以「两个附件各自一组」在真实回包里也观测不到；
`status` 只见到 `ok`，`contentGaps` 只见到 `[]`。

两份 fixture 并存，测试对两份都跑（`packages/connectors/test/tender-radar-document-live.test.ts`，
用例名带 `@live`；手写样例 `fixtures/tender-document/contract-sample.body` **未删未改**，三种 `source`
与三种 `status` 仍只由它提供）。`vitest run packages/connectors` → 20 files / 182 tests 全绿。

物证：`shots/2026-12-13-wave3-live/01-original-structured.png`（同一份回包的界面）；
日志 `GET /v1/tenders/34da030f…/document 200 requestId=5fe5df4b…`（fixture 那条）、`b98ec8cf…`（UI 那条）。

## ④ 中标同行 — `179cdc0a` / `47aae7e7`

**通过**。`179cdc0a`（深圳光明区）20 张卡里命中「一部分」的组合直接出现 3 次，措辞与清单一致：

```
同品类 · 同城 · 金额接近 ×2   同品类 · 金额接近 ×3   同品类 · 同城 ×1
同品类 · 同省 · 金额差距较大 ×3   同品类 · 金额档接近 ×4   同品类 · 同省 ×3   同品类 · 金额差距较大 ×4
面板文本：% 命中=[] ；「相关度/高度相关/弱相关/中度相关」命中=[]
```

- **无 `basis` 的记录**：`47aae7e7` 20 张卡里 3 张有 `basis`、17 张没有；没有的那张**不显示命中行**
  （卡内无 `[data-testid=case-basis]`），只带 `title="平台未提供匹配依据"`。注：真机用的是
  `basis: []`（空数组），字段整体缺失的形态这批数据里没有。
- **顺序**：DOM 20 张卡的 `.case-title` 与回包 `items[].title` 逐位相同（`sameOrder=true`），
  客户端没有重排。
- 三种「没有」没有被合并：`cases-unavailable`（404/501 才算接口未上线）、`cases-empty`（200 + 空数组）、
  失败（其它错误）在代码里是三个分支（`radar-detail.tsx:306-317`）；真机这次只能走到 `ready`。

物证：`shots/2026-12-13-wave3-live/04-similar-basis.png`、`04-same-province-far.png`、
`04-no-basis-tooltip.png`；日志 `…/179cdc0a…/similar 200 requestId=981f9e3f…`（UI）、
`d01c4a5b…`（抓包本体）、`…/47aae7e7…/similar 200 requestId=a70a082a…`。

## 三层语义："没正文" 与 "正文缺一块" 是两种状态（平台定论，2026-12-13）

今天这三层都在真机上验过了，合起来才是完整的：

- `missing` = 任何版本都没有 chunk；
- `outdated` = 当前版本没有、但旧版本有；
- `contentGaps` / `pagesWithoutText` **只在"有正文"的前提下**描述缺哪块、缺哪页。

**它们不能互相解释**：`contentGaps: []` 不等于"原文完整"（它只说"没有 ord 洞"）；`status=missing` 也不是"缺了一块"。
客户端依据区那条五级阶梯（`skipped_budget → missing/outdated → contentGaps 非空 → 页级有洞 → 未发现缺失`）
正是这条语义的界面投影——每一档都在回答一个不同的问句，所以**不许把两档合并成一句话**。

## 另两项（一并记，不单独判）

**服务端排序**：用真实回包（`2026-12-13-wave3-live-evidence/similar-179cdc0a.body.json`，requestId
`d01c4a5b…`）算，不靠「页面看起来顺眼」：

```
similarity: 1,1,.75,.75,.75,.75,.725,.725,.725,.675,.675,.675,.675,.65,.65,.65,.575,.575,.575,.575
非递增=true   契约的 publishedAt：20/20 条**没有这个字段**
同一 similarity 内 awardedAt 非递增：违反 0 处
同一 similarity 内 id 非递增：违反 3 处（这些对的 awardedAt 不同）
(similarity, awardedAt) 都相同的四组内 id 降序：全部成立
```

结论：服务端实际次序是 `similarity DESC → awardedAt DESC → id DESC`。

> **2026-12-13 修正**：本报告初版在这里写的是"`publishedAt` 契约措辞对不上"，**那是误判**。平台侧核实：
> 排序键是 DB 列 `PublishedAt`，两种 kind 共用；award 在 `similar.go:476` 把它以 `awardedAt` 发出，列表才叫
> `publishedAt`。所以 award 回包**本来就不该**有 `publishedAt` 这个字段名，`contract-v1.md` §13.1 是对的。
> **本报告实测的"20/20 无 `publishedAt`、`awardedAt` 20/20"，恰好是排序正确的证据，不是契约错误。**

客户端确实没排序。

**写操作闸门已全放开**：本机目录 `…/agent-data/tender-radar/YDJ/personal/store.json` 的 `shared`
是空数组（`34da030f` 不在里面）；`connectorValidateTarget` 对全部 10 个写动作
（`analysis.cancel/create/export/feedback`、`bid.create_project`、`tender.claim/feedback/
generate_analysis/release/status`）都回 `ok:true`；空 id 才被挡，且挡它的是**服务端**
（`GET /v1/tenders/000…0 → 404`，日志 requestId `005193f5…`）。详情页
`认领商机 / 生成团队详评 / 导入到标书写作 / 商机状态 select` 全部可用；`导出简报` 是 disabled，但那是
`disabled={!analysisId}`（这条商机还没有团队详评），不是目录预判。**没看到 `TARGET_UNKNOWN` 类
「点了必然失败」的按钮。** 未执行真实写入（会改平台数据），故「点下去服务端接受」这半程未验。

物证：`shots/2026-12-13-wave3-live/05-write-actions-enabled.png`。

## 发现的问题（只报告，未改生产代码）

1. **`moneyText` 把 150 元显示成「¥0 万」**（小 bug，真机可见）。
   - 复现：真机 → 招标雷达 → 商机 `47aae7e7`（荆门市拘留所管道直饮水项目劳务施工）→ 相似案例 →
     第 4 张卡「中标：重庆澍德厨房设备有限公司 · **¥0 万** · 12-10 00:00」；回包该条
     `winnerMoney={amount:150,currency:"CNY"}`（requestId 见证据文件）。
   - 猜测位置：`apps/desktop/agents/tender-radar/surface/model.ts:568-571`
     （`¥${(amount/10_000).toLocaleString('zh-CN',{maximumFractionDigits:1})} 万`，150/10000 四舍五入成 0），
     渲染点 `apps/desktop/agents/tender-radar/surface/components/radar-detail.tsx:431-436`。
   - 影响面：低于 5000 元的中标金额全部显示 `¥0 万`；②③④ 的判据都不涉及它，故没有据此判 fail。
2. ~~排序契约措辞对不上~~ **已撤回（2026-12-13）**：不是契约错——排序键是 DB 列 `PublishedAt`（两种 kind 共用），award 以 `awardedAt` 发出、列表才叫 `publishedAt`，award 回包本就不该有它。实测数据恰好证明排序正确，见「另两项」。
   这是平台侧/契约文档的事，客户端无改动需求。
3. **② 的通过侧在现网不可验**：83 条商机里没有一条 `contentGaps` 非空。若要求真机验收这一条，
   需要平台侧造一条有缺口的商机（或把某条的解析缺口落库），否则只能停在「`[]` 不撒谎」这半条。
4. `d858c8ad` 的附件组物理跳页（`1,2,4`）却没有 `contentGaps`——平台侧缺口检测的口径问题，见 ②。

## 交付物

- 报告：`docs/superpowers/reports/2026-12-13-wave3-live-verification.md`（本文件）
- 截图：`docs/superpowers/reports/shots/2026-12-13-wave3-live/*.png`（1×4 张 + 2×1 + 4×3 + 5×1）
- 证据：`docs/superpowers/reports/2026-12-13-wave3-live-evidence/`
  （`dom-and-log.md`、`similar-179cdc0a.body.json`、`document-scan-12-tenders.csv`）
- ③ 的提交（单独一个）：`packages/connectors/test/fixtures/tender-document-live-34da030f.json`
  + `packages/connectors/test/tender-radar-document-live.test.ts`
- 主检出 `C:\Users\YDJ\Desktop\SparkiiDesktop-Pi` **没有**任何改动/提交；本工作区除上面的 fixture、
  测试、报告、截图外未改生产代码。

---

# 追加（同日）：② 缺口样本复核 + 写闸真写

两节的截图都在 `docs/superpowers/reports/shots/2026-12-13-wave3-live/`，日志行仍取自
`%LOCALAPPDATA%\SparkiiDesktop\data\logs\sparkii.log.jsonl`，审计行取自应用自己的
`audit.db`（`window.sparkii.diagnostics().audit` 是同一份数据）。

## ② 补验（缺口样本 0244e58a）— **未判定（阻塞：样本不在桌面端可见列表）**

平台给了样本商机 `0244e58a830b41618939d172d4c4cdd5`（包头市金蒙稀土…直饮水服务询比采购公告），
写入了 5 条**非真实原文**的验证 chunk，造出两个真实 `ord` 洞。回包侧已经按预期到齐，但**界面到不了**，
所以三条渲染判据（画在缺口位置 / 处数与「依据」一致 / 未定位 tooltip）在本轮**没有判定**。

### 事实（可复现的观测）

- `GET /v1/tenders/0244e58a…` → **200**，`privacy=team`，`score.band=reject`，`id` 一致
  （requestId `e4d86abd5f964f778ff1eedfcf558b95`、`3085cab751e54ecfbf7ccba389c5a17f`）。
- `GET /v1/tenders?limit=100` → **83 条**，`counts.all=83`，`page.hasMore=false`，**这 83 个 id 里没有它**；
  这 83 条的 `score.band` 分布是 `watch=65 / follow=17 / strong=1`，**`reject` 为 0 条**。
- `GET /v1/tenders/0244e58a…/document` → **200**，`status=ok`，5 条 chunk，`contentGaps` **两条**
  （requestId `2e73bbd4e058493db91b5ca58a0e5852`）：

```
pages:  announcement       ord=1 paragraph=1  【内部验证·非真实原文】第 1 块…
        announcement       ord=2 paragraph=1  【内部验证·非真实原文】第 2 块…
        announcement       ord=4 paragraph=2  【内部验证·非真实原文】第 4 块…
        attachment_text    ord=1              【内部验证·非真实原文】附件文本第 1 块。
        attachment_text    ord=3              【内部验证·非真实原文】附件文本第 3 块。
contentGaps: [ { "ord": 3, "source": "announcement" },
               { "ord": 2, "paragraph": 1, "source": "attachment_text" } ]
```

即：公告组 `1,2,4` 缺 `3`（缺口**没有** `paragraph`，符合「不猜」），文字层 `1,3` 缺 `2`
（缺口**带** `paragraph: 1`，符合「能给就给」），`status` 仍 `ok`。

**十点五十九分的复查（同一路径、同一票，两次都是 200）**：`GET …/document` 变成 `status=missing`、
`pages: []`、`contentGaps: []`（requestId `cfc29d1a4d7d4ed7add772641625d80e`）——那 5 行验证 chunk 在
10:50 与 10:59 之间被平台侧撑掉/重算了，且新体已落盘
`2026-12-13-wave3-live-evidence/document-0244e58a-1059-missing.body.json`（同目录 `…-NOTES.md` 记两次
结果与 10:50 的转写）。所以就算它进了可见列表，现在也没有可渲染的缺口了。

**结案（2026-12-13，平台侧确认）**：这不是"数据消失"，是**平台把那 5 行验证 chunk 从 `0244e58a` 整体搬到了 `b16cb1ac`**，
搬完 `0244e58a` 回到 0 chunk，于是 `/document` 从 `status=ok` 变成 `status=missing` + `pages: []`——
**这正是"这条商机没有正文"的正确表示**，两次 200 都合法。之前写成"被撑掉/重算"是猜测，以此段为准。

### 推断（写清楚是推断）

按部署 tag `d627ec7` 的 `internal/radar/api/tender.go:76-79`：`GET /tenders` 不带 `status` 参数时
过滤 `status <> 'excluded'`。所以它大概率是 `radar_tender.status='excluded'`——这能同时解释
「单条 200、列表没有」「列表里 `band=reject` 为 0」。客户端侧也拿不出来：`status=excluded` /
`scored` / `watch` 都被平台回 **400**，`claimedBy=me` 被忽略；而 `Claim` 的 SQL
（`internal/radar/access/access.go:178`）要求 `status <> 'excluded'`，所以「认领一下让它变成 claimed」
这条捷径也不成立（会直接被服务端拒）。**没有绕过**：没有拼 DOM、没有改 status、没有造第二条商机。

### 结论与后续

- 桌面端商机列表看不到 `excluded` 的商机 ⇒ **这类商机的缺口标记在当前客户端形态下无法用真机验**
  （不是「渲染不对」，是「到不了渲染」）。
- 要真机验这一条，需要平台把样本放到可见状态（`status` 非 `excluded`），或换一条**可见**商机承载
  同样的验证 chunk；两者都是平台侧的数据动作，本轮不做。
- 三条判据的客户端逻辑（`model.ts` 的 `gapPosition` / `markPlatformGap` / `insertAt`）与本样本的
  期望落位**没有实测**，报告不替它下结论。

> **验证用假数据提醒**：`0244e58a` 里这 5 行 chunk（文本都以「【内部验证·非真实原文】」开头）是
> 平台写入的验证数据，不是真实公告；验完请平台删掉（连同为该样本建的结论），别留在现网语料里。

## 写闸真写（15416676）— **通过（认领 / 释放各一次，各 200，已回到无人认领）**

商机 `1541667604bd494db900e0bf1440b5b8`（大庆市让胡路区龙岗街道社区卫生服务中心饮水器比价采购，
`privacy=team`、无正文、无人认领）。**只做「认领 → 释放」**，没碰跟进状态（`followUp.status`
前后都是 `new`，`followUp.updatedAt` 因认领/释放被服务端改写，但 `status` 未变）。

### 1. 认领

- UI：详情页按钮 `认领商机` → 点击后变 **`取消认领`**（这是客户端唯一的「已认领」表示；
  `05b-claim-before.png` → `05b-claim-after.png`）。
- 请求：`POST /v1/tenders/15416676…/claim` → **200**，requestId **`b53504da3d334a6faa577e169fe45dcb`**。
- 平台回读（`GET /v1/tenders/15416676…`，requestId `abdff4322fff4a3f8bcfb117536bc475`）：

```
claim: { "claimedAt": "2026-12-13T18:56:40+08:00",
         "userId": "c9fae8f357bd4a20b21275bee9080393", "userName": "sadmin" }
followUp: { "ownerUserId": "c9fae8f357bd4a20b21275bee9080393", "status": "new" }
```

### 2. 释放

- UI：按钮回到 **`认领商机`**（`05b-claim-released.png`）。
- 请求：`DELETE /v1/tenders/15416676…/claim` → **200**，requestId **`52b18a24228f45679ad35d7950cc45ec`**。
- 平台回读（requestId `710fec0572d244189c0718434a3ee3fa`）：`claim` 字段**消失**，
  `followUp: { "ownerUserId": "", "status": "new", "updatedAt": "2026-12-13T18:57:06+08:00" }`
  → 回到「无人认领」；该商机仍在默认列表里（释放把 `status` 写回 `follow`，不是 `excluded`）。

### 3. 审计原文（应用自己的 `audit.db`，`diagnostics().audit` 同一份）

本机审计的动作名是 `connector.action.completed` + `payloadSummary: action=tender.claim|tender.release`
（`radar_claim` 在这个应用里没有这个动作名；见下面的口径说明）。认领/释放各三行、原样：

```
{"id":"f57e40cc-410a-4a4f-818c-9090069dea72","ts":1797159397621,"actor":"desktop:YDJ","action":"connector.target.allowed","resource":"external-service:tender-radar","payloadSummary":"action=renderer:tender.claim targetTenderId=1541667604bd494db900e0bf1440b5b8","decision":"allowed"}
{"id":"bf6d7a9c-446c-4799-917f-f009badce072","ts":1797159397761,"actor":"desktop:YDJ","action":"connector.target.allowed","resource":"external-service:tender-radar","payloadSummary":"action=renderer-execute:tender.claim targetTenderId=1541667604bd494db900e0bf1440b5b8","decision":"allowed"}
{"id":"86521879-a3e6-4853-93f1-c63634e32fb8","ts":1797159397847,"actor":"desktop:YDJ","action":"connector.action.completed","resource":"external-service:tender-radar","payloadSummary":"action=tender.claim requestId=6cc184bc-2641-4c20-b6fd-304733020763","decision":"allowed"}
{"id":"e92671a0-9d77-429e-9b55-ec0328aa6c7e","ts":1797159423430,"actor":"desktop:YDJ","action":"connector.target.allowed","resource":"external-service:tender-radar","payloadSummary":"action=renderer:tender.release targetTenderId=1541667604bd494db900e0bf1440b5b8","decision":"allowed"}
{"id":"e9b1b3bd-4279-4be0-9168-5a98b03bf867","ts":1797159423581,"actor":"desktop:YDJ","action":"connector.target.allowed","resource":"external-service:tender-radar","payloadSummary":"action=renderer-execute:tender.release targetTenderId=1541667604bd494db900e0bf1440b5b8","decision":"allowed"}
{"id":"84eff4b2-42c5-4cf5-8cdb-9701a4a770d4","ts":1797159423651,"actor":"desktop:YDJ","action":"connector.action.completed","resource":"external-service:tender-radar","payloadSummary":"action=tender.release requestId=1877b63f-707b-4bf8-aa38-a594ca6cd84b","decision":"allowed"}
```

审计里的 `requestId` 是客户端自己生成的 uuid（`6cc184bc…` / `1877b63f…`），与平台回的
`x-request-id`（`b53504da…` / `52b18a24…`）是两个号，两对都在上面。

**平台侧审计（2026-12-13 由平台同学从库里取出，事件名以代码为准）**：

| create_date | action | target_id | actor_id |
|---|---|---|---|
| 2026-12-13 18:56:40 | `radar_tender_claimed` | `1541667604bd494db900e0bf1440b5b8` | `c9fae8f357bd4a20b21275bee9080393` |
| 2026-12-13 18:57:06 | `radar_tender_released` | 同上 | 同上 |

actor 是 `sadmin@cyml.com`（桌面端登录用的账号），两条间隔 26 秒；事后 `claimed_by` 空、`claimed_at` NULL、
`follow_up_status` 空——与客户端观测一致。

> 命名纠正：这两条的**事件名**是 `radar_tender_claimed` / `radar_tender_released`（`internal/radar/access/access.go:197/227`），
> `radar_claim` 只是**表名**。本报告初版把两者混用过，以这一节为准。
> 桌面侧读不到平台审计表：桌面只允许 `/v1/*`，平台审计是 `/api/v1/radar/admin/audit`（管理员），
> 所以这节的数据来自平台侧，不是客户端取到的。
`radar_claim` 是表名，不是审计动作名——如果验收要的是平台侧那两行，需要平台同学从库里取/贴。
应用能看到的最接近痕迹是商机时间线：`kind=claimed, title=认领商机, at=2026-12-13T18:56:40+08:00`。

### 4. 本机目录没有变动

`%LOCALAPPDATA%\SparkiiDesktop\data\agent-data\tender-radar\YDJ\personal\store.json`：
`keys=[manual,shared,overlays,isolatedSessions,privacy,privacyRevision,privacyState]`，
`shared` 长度 **0**，整个文件既不含 `15416676` 也不含 `0244e58a` → 认领/释放走的是平台，不是本机清单。

### 5. 确认框（自动化口径，写明）

两条写操作都弹了原生确认框（`dialog.showMessageBox`，`message=确认操作`）；本次用驱动在主进程里
把 `showMessageBox` 临时替换成返回「确认」（`response:1`），**没有改任何产品代码**，抓到的两句原文是：

```
认领商机（1541667604bd494db900e0bf1440b5b8）\n该操作会更新团队商机记录并记录审计。
取消认领（1541667604bd494db900e0bf1440b5b8）\n该操作会更新团队商机记录并记录审计。
```

其余路径（服务端目标复核、确认前后各一次 `renderer:` / `renderer-execute:` 校验、审计）都是真跑的。

### 截图

`05b-claim-before.png`（无人认领：按钮「认领商机」）→ `05b-claim-after.png`（认领中：按钮「取消认领」）
→ `05b-claim-released.png`（已释放：按钮回到「认领商机」）。

### ② 补验（新样本 b16cb1ac）— **通过（三条全中）**

平台换了样本：`b16cb1ac904442ef81074ceb947bf4a6`（「净水器直饮水机（第二次）网上询价公告」，
`status=watch`、`band=watch`、score 50、`privacy=team`、无人认领）。**先复查可见性**：
`GET /v1/tenders?limit=100` 回 83 条、`counts.all=83`，**它在列表里**（requestId `c307e5d5…`），
所以下面的界面证据是从列表点进去的，不是拼出来的。

回包（`GET …/document` → 200，UI 那次 requestId `3ea48d1a84474cff8abe374d56bc9da2`；
落盘见 `2026-12-13-wave3-live-evidence/document-b16cb1ac.body.json`）与预期完全一致：

```
pages:  announcement    ord=1 paragraph=1  【内部验证·非真实原文】zlbx:announcement 第 1 块…
        announcement    ord=2 paragraph=1  …第 2 块…
        announcement    ord=4 paragraph=2  …第 4 块…            ← 缺 ord 3，缺口不给 paragraph
        attachment_text ord=1              …zlbx:attachment-text 第 1 块…
        attachment_text ord=3              …第 3 块…            ← 缺 ord 2，缺口给 paragraph:1
contentGaps: [ { "ord": 3, "source": "announcement" }, { "ord": 2, "paragraph": 1, "source": "attachment_text" } ]
status: ok
```

界面 DOM（`[data-testid=document-body]`，`data-shape=structured`；`p` 的 `data-doc-gap` 就是标记）：

```
公告正文（announcement）
  0 text  「…第 1 块…第 2 块…」        ← 同 paragraph=1 的两条 chunk 合成一段（124 字）
  1 GAP   data-doc-gap=1 「（内容缺失 1 处）」
  2 text  「…第 4 块…」
附件文本（未取得文件）（attachment_text）
  0 text  「…zlbx:attachment-text 第 1 块…」
  1 GAP   data-doc-gap=1 「（内容缺失 1 处）」
  2 text  「…第 3 块…」
```

1. **画在缺口位置，不是段尾** ✅ 两组标记都落在 `index 1`（两块正文之间）：公告组在「第 2 块」之后、
   「第 4 块」之前（对应 `ord=3` 的洞），文字层在「第 1 块」之后、「第 3 块」之前（对应 `ord=2` 的洞）。
   段尾长什么样：标记会排在 `index 2`（最后一块正文之后）——不是这次的结果。
2. **处数与「依据」里的 N 一致** ✅ DOM 里 `[data-doc-gap]` **2 个**，每个 `count=1`，合计 2；
   `[data-testid=evidence-basis]` = **「依据：原文有缺失（2 处）」**。
3. **未定位 tooltip** ✅ 两条缺口都有位置信号（都靠组内 `ord` 定位），所以
   **没有**「另有 N 处未定位」：`basis.title` 只有 `"原文有缺失（2 处）"` 这一句，
   `unlocatedGapCount` 为 0；`[data-testid=partial-badge]` 不存在。

截图：`02c-gap-both-blocks.png`（两组各一处标记，位置清楚）、`02c-gap-basis-2.png`
（依据「2 处」与公告组标记同屏）。

> **假数据（已于 2026-12-13 19:1x 由平台删除，`affected 5`）**：这个样本的 5 条 chunk 全部以「【内部验证·非真实原文】」开头
> （`zlbx:announcement` 第 1/2/4 块、`zlbx:attachment-text` 第 1/3 块），是平台写入的验证数据，
> **不是真实公告**；`contentGaps` 的两条也是为这批假 chunk 造的。
> 删除后核查：`b16cb1ac` 与 `0244e58a` 各 0 chunk、全库 `【内部验证%` 残留 0 行、可见集合带正文回到 12 条。
> **所以本节截图记录的是一批已经不存在的验证数据**——读这些截图时请按"当时的样态"理解，不要当成现网内容。
