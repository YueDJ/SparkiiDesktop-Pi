# Wave 3 部署后四条真机联调（2026-12-13）

服务端 `sparkiirag:v1.1.0-d627ec7`（含 `#41`、`/document` 契约、`/similar` 的 `basis`），客户端
`main` = `ec1bc4ad`（含 Wave 3 `91a2c6f8`）。**只看真机/真实回包，fixture 绿不算过。**

| # | 判定 | 用的商机 | 一句话 |
| --- | --- | --- | --- |
| ① 原文分段 | **通过**（两种附件并存的子场景缺数据） | `34da030f` | `structured`：`公告正文` + `附件 1（3 页）`；无「第 N 页」、无「第 0 页」；`查看附件` 跳到附件 tab 并高亮该行 |
| ② 缺口标记 | **无法判定（真机无数据）** | — | 83 条商机只有 12 条有原文，`contentGaps` **12/12 都是 `[]`**；`[]` 那侧的现象已验（不出现「内容缺失」） |
| ③ 真实 `/document` → 第二份 fixture | **通过** | `34da030f` | 新 fixture 落库，`unmapped: []`；组键 `(source, attachmentId)`、`ord` 每组从 1、`pageCount` 附件组 37/37 |
| ④ 中标同行 | **通过** | `179cdc0a` / `47aae7e7` | 「同品类 · 同省 · 金额差距较大」；无百分比/无相关度档位；无 `basis` 卡片只留 tooltip；列表顺序 = 回包顺序 |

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
