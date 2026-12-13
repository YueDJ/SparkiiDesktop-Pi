# Wave 3 真机联调 · 原始证据（DOM 文本 / 日志行 / 抓到的回包）

配套报告：`docs/superpowers/reports/2026-12-13-wave3-live-verification.md`
截图目录：`docs/superpowers/reports/shots/2026-12-13-wave3-live/`

本文件只放**长文本**：报告里每条结论引用的 DOM 片段与 `external_request` 日志行。所有 requestId
都是应用自己那次请求的物证（`%LOCALAPPDATA%\SparkiiDesktop\data\logs\sparkii.log.jsonl`）。

## 运行环境

| 项 | 值 |
| --- | --- |
| 工作区 | `C:\Users\YDJ\orca\workspaces\SparkiiDesktop-Pi\tuna`（worktree，`main` = `ec1bc4ad`，含 Wave 3 `91a2c6f8`） |
| 构建 | `pnpm build:renderer` + `pnpm build:main`（dev，未打包） |
| 启动 | `electron .`（Playwright `_electron.launch`，cwd = `apps/desktop`），`SPARKII_RELEASE_KEYS_FILE=$HOME/.sparkii-release-keys/public-key.json` |
| 数据目录 | 真实目录 `%LOCALAPPDATA%\SparkiiDesktop\data`（**沿用应用已有登录**，未新建账号、未改 settings） |
| 平台 | `http://1.94.55.61`，`platformStatus`: `state=live`，`managed=true`，`features.tenderRadar=true`，`displayName=sadmin` |
| 语料 | `/v1/tenders`：`counts.all=83`，`page.hasMore=false`（团队商机全量 83 条） |

## 日志行（原样，仅取 ctx 字段）

```
2026-12-13T10:30:41.115Z external_request tender-radar GET /v1/tenders/34da030fc285449fa731a0c915a2121b/document 200 41ca83a529a540d09591ce741edbdb71   # 打开「招标原文」tab（UI）
2026-12-13T10:32:24.427Z external_request tender-radar GET /v1/tenders/34da030fc285449fa731a0c915a2121b/document 200 b98ec8cfa3604da3822acbb2ea0dd846   # 再次打开「招标原文」+「查看附件」跳转（UI）
2026-12-13T10:31:26.785Z external_request tender-radar GET /v1/tenders/34da030fc285449fa731a0c915a2121b/document 200 5fe5df4b2f5d4cedb2e24c8b56137398   # ③ fixture 用的同一条回包（连接器层取回）
2026-12-13T10:32:24.343Z external_request tender-radar GET /v1/tenders/34da030fc285449fa731a0c915a2121b          200 58c24e21681d41cdadb4a1b3bb4f9c48   # 详情（附件列表 2 条）
2026-12-13T10:31:29.760Z external_request tender-radar GET /v1/tenders/179cdc0a8fca4d8e9a16c566266a86d6/similar   200 d01c4a5b860641a5abc2420647acc2bb   # ④ 抓包（排序检查用这份）
2026-12-13T10:31:36.853Z external_request tender-radar GET /v1/tenders/179cdc0a8fca4d8e9a16c566266a86d6/similar   200 981f9e3f9abc44a6b8d7c38669fc0290   # ④ 点「相似案例」tab（UI）
2026-12-13T10:31:55.288Z external_request tender-radar GET /v1/tenders/47aae7e733004da7b19ff3a3b68e699c/similar   200 a70a082a0bb2489382bdc915a8d24c9b   # ④ 无 basis 记录的商机（UI）
2026-12-13T10:32:20.210Z external_request_failed tender-radar GET /v1/tenders/00000000000000000000000000000000 404 005193f54d894b3382cb4a7fe511ab1e errorCode=NOT_FOUND  # 写闸门探测：空 id 由服务端否掉
```

两条 `CONNECTOR_DENIED`（10:29:38 / 10:29:45）是本次探测自己的失误：我把 `?limit=100` 拼进了
`path`（渲染层请求校验只收 path，query 走 `query` 字段），不是产品问题。

## ① 原文分段（商机 `34da030f`）

DOM：`[data-testid=document-body]` 的 `data-shape=structured`，两组：

```
group kind=announcement  head=公告正文            jump=false  blocks=3
  first=「项目概况\n江西省上饶市铅山县农村饮用水安全整治提升工程(武夷山、河口净水设备标段) 招标项目…」
  last =「合同履行期限：详见招标文件。\n本项目不接受联合体投标。\n二、申请人的资格要求…」
group kind=attachment    head=附件 1（3 页）      jump=true   blocks=3   att=fbe1036d560d4e12827b2112dda6d9f0
  first=「项目概况江西省上饶市铅山县农村饮用水安全整治提升工程(武夷山、河口净水设备标段)…」
  last =「项目[REDACTED_CONTACT] 电话：[REDACTED_PHONE]」
body 内 「第 N 页」命中 = []      「第 0 页」= false       「内容缺失」= false
```

`查看附件` 点击后：`[role=tab][aria-selected=true]` = `附件`；
`[data-testid=attachment-row]` 两行 →
`{text: "PDF dfcb0447…552b.pdf 150 KB · 已解析", highlighted: "true"}`、
`{text: "PDF c19d5741…c507.pdf 411 KB · 解析失败", highlighted: "false"}`。
（详情 `attachments[]` 两条：`fbe1036d…` parsed、`30949fce…` failed；后者没有 chunk，所以不进原文。）

第三条分区（`attachment_text`）在另一条真实商机 `d598db33` 上验到：唯一一组
`kind=attachment_text  head=附件文本（未取得文件）  blocks=2`，`data-shape=structured`。

## ② 缺口（真机数据里**没有**非空 `contentGaps`）

`docs/superpowers/reports/2026-12-13-wave3-live-evidence/document-scan-12-tenders.csv` 是 12 条
有原文的商机（其余 71 条 `status=missing`）逐组扫描结果：`contentGaps` 12/12 都是 `[]`。

`[]` 那条的界面事实（商机 `34da030f`，原文已加载）：

```
[data-testid=evidence-basis]  textContent = 「依据：原文未发现缺失」   title = null
[data-doc-gap] 元素数 = 0     正文「内容缺失」= false     [data-testid=partial-badge] 不存在
```

## ③ 真实 `/document` 回包

回包见 `packages/connectors/test/fixtures/tender-document-live-34da030f.json`（20 047 字节，41 条
chunk，只留响应体）。`normalizeDocumentWithReport` 的结果（`node --experimental-strip-types` 直跑）：

```
{
  "unmapped": [],
  "status": "ok",
  "pages": 41,
  "contentGaps": [],
  "groups": {
    "announcement/-":                        { chunks: 4,  ord: [1, 4],  ordStartsAt1: true,  pageCount: [null], pdfPages: [0] },
    "attachment/fbe1036d560d4e12827b2112dda6d9f0": { chunks: 37, ord: [1, 37], ordStartsAt1: true,  pageCount: [3],    pdfPages: [1, 2, 3] }
  }
}
```

## ④ 中标同行（商机 `179cdc0a` / `47aae7e7`）

`179cdc0a`，`[data-testid=case-card]` 共 20 张，逐张 `basis` 文本（前 9 张）：

```
同品类 · 同城 · 金额接近
同品类 · 同城 · 金额接近
同品类 · 金额接近
同品类 · 金额接近
同品类 · 金额接近
同品类 · 同城
同品类 · 同省 · 金额差距较大
同品类 · 同省 · 金额差距较大
同品类 · 同省 · 金额差距较大
```

面板文本里 `%` 命中 = []，`相关度 / 高度相关 / 弱相关 / 中度相关` 命中 = []。

顺序比对：DOM 20 张卡片的 `.case-title` 与服务端 `items[].title` **逐位相同**
（`sameOrder=true`，长度 20/20）。

`47aae7e7`：20 张卡片里 3 张有 `basis`、17 张没有；无 `basis` 那张
`title="平台未提供匹配依据"`，且卡片内没有 `[data-testid=case-basis]` 元素：

```
{ idxCards: 3, tooltip: "平台未提供匹配依据",
  text: "专业维修厨房设备，机械设备，制冷设备，热水系统，抽排系统，直饮水设备等 重庆澍德厨房设备有限公司中标，金额 150元 · 重庆/重庆/南岸区 中标：重庆澍德厨房设备有限公司 · ¥0 万 · 12-10 00:00 地区：重庆/重庆/南岸区" }
```

## 另两项

### 服务端排序（用 `similar-179cdc0a.body.json`）

```
similarity            : 1,1,0.75,0.75,0.75,0.75,0.725,0.725,0.725,0.675,0.675,0.675,0.675,0.65,0.65,0.65,0.575,0.575,0.575,0.575
similarity 非递增     : true
items[] 上出现的键     : awardedAt,basis,buyer,categoryNames,id,kind,region,similarity,sourceUrl,summary,title,winnerMoney,winnerName
publishedAt            : 20/20 缺失
同一 similarity 内，awardedAt 非递增 : 违反 0 处
同一 similarity 内，id 非递增       : 违反 3 处（例：0.75 组 d462ba03 → b72729a6 之后 690c331d，awardedAt 不同）
(similarity, awardedAt) 都相同的四组内 id 降序：1|12-10 da71bebc>b0aa862a；0.75|12-07 b72729a6>690c331d；0.725|12-09 79637deb>4ead123f；0.575|12-10 f4d095f1>dccaa976>8c7a6925>86c44110
```

即：实际次序是 `similarity DESC → awardedAt DESC → id DESC`；契约写的 `publishedAt DESC` 在这批
award 记录里根本没有该字段。

### 写操作闸门（本机目录 `shared: []`）

`%LOCALAPPDATA%\SparkiiDesktop\data\agent-data\tender-radar\YDJ\personal\store.json`：
`keys=[manual,shared,overlays,isolatedSessions,privacy,privacyRevision,privacyState]`，
`shared` 数组长度 0（本机目录里没有 `34da030f`）。

`window.sparkii.connectorValidateTarget('tender-radar', '34da030f…', <action>)`：

```
analysis.cancel ok=true   analysis.create ok=true   analysis.export ok=true   analysis.feedback ok=true
bid.create_project ok=true
tender.claim ok=true      tender.feedback ok=true   tender.generate_analysis ok=true
tender.release ok=true    tender.status ok=true
```

空 id（`000…0`）→ `{ok:false, error:{code:"HTTP_ERROR", message:"target tender could not be verified"}}`，
日志里就是上面那条 `GET /v1/tenders/000…0 → 404`：拦它的是**服务端**，不是本机目录。

详情页按钮（`34da030f`）：

```
认领商机 disabled=false | 生成团队详评 disabled=false | 导出简报 disabled=true | 导入到标书写作 disabled=false
select[aria-label=商机状态] disabled=false value=new
```

`导出简报` 的 disabled 来自 `disabled={!analysisId || busy}`（这条商机还没有团队详评），
不是目录预判；页面上没有 `TARGET_UNKNOWN` 类「点了必然失败」的按钮。
