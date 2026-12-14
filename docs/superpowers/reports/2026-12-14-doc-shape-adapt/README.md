# 原文双形状 + 同类中标真实态 + 额度三种边界（部署前置）

- 2026-12-14｜开工 `main` `bf92b9a8`（origin/main 当时未前进），收尾已 `merge origin/main@84a769bc`（标书成品 P0 那批；与雷达无文件重叠，无冲突）｜只改客户端（surface + connectors 归一化层），未动平台侧、未改首屏 IA。
- 契约口径取自 `SparkiiRAG@9672cbb8` 的 `contract-v1.md` §13/§14 与 `contract-v1-detail-delivery.md` §1/§2（只读核对）。

## 三条：改前 → 改后（各一句）

1. **原文页**：改前老形状按 chunk 页号渲染（公告 `page=0` 印成「第 0 页」），`status=missing/outdated` 共用一句
   「平台还没有收录这条商机的原文」（`outdated` 假装能看旧版）；改后按 `pages[].source` 探测形状（无 `source` 走旧分支），
   新形状按 `announcement → attachment → attachment_text` 分区、公告不标页码，`missing`/`outdated` 各一句自己的话 +
   「刷新原文」出口，`outdated` 明写「我们这边看不到旧版内容」。
2. **同类中标**：改前只渲染一页卡片、说不出「一共多少条」；改后读 `page.total` 写「按相似度排序的全部历史 · 共 N 条」、
   `items[0]` 写「最近一家：中标人 · 中标日」，`items=[] & total>0` 单列一句（不说「没有」），无时间窗措辞。
3. **额度**：改前 `/v1/usage` 与动态共用一个 `Promise.all`（成员 403 → 整块报错），`limit=0` 当「未知」不敢显示；
   改后额度与动态分开取、403 静默无额度行（不报错、不显示 0/未知、按钮可用），`limit=0` 显示「不限」，
   `used>=limit>0` 显示「今日已用完（明日 0 点重置）」并**只在这一种情况**禁用生成按钮。

## 断言（4 个新文件 + connectors 2 组，33 条新用例）

- `tender-radar-doc-shapes.test.tsx`（13）：形状探测、**parity**（同一份内容的新旧形状 → 分区名与正文逐字一致、
  都不出现「第 0 页」、都不自己编缺口）、`status` 三值各文案与出口、`contentGaps` 与 `pagesWithoutText` 分两句且
  互不冒充（双向反向断言）、`missing` 与 `skipped_budget` 两条独立事实（双向反向断言）。
- `tender-radar-case-state.test.tsx`（9）：真回包夹具（20 条 / `total=197` / `hasMore=true`）的条数与「最近一家」、
  无时间窗措辞、`items=[] & total>0`、`total=0`、`basis=[]`、403/网络失败都不许说成「没有同类中标」。
- `tender-radar-quota-boundaries.test.tsx`（9）：`limit=0`→「不限」、403→无额度行且按钮可用（工作台级：无错误横幅）、
  `5/5`→「今日已用完（明日 0 点重置）」+ disabled、部署前无 `dailyAnalysis` 时不显示次数。
- `tender-radar-similar.test.ts` +3（`page.total` 解码）、`tender-radar-usage.test.ts`（4，`dailyAnalysis` 解码）。

### 能红（`scripts/mutation-probe-doc-shapes.sh`，11 组探针全红、恢复后全绿）

`M1` 形状探测恒 false（4/13 红）·`M2` 空态忽略 `status`（3/13）·`M3` 页级缺口回 `pageCount` 减法（4/20）·
`M4` 不渲染条数与最近一家（5/9）·`M5` `items=[]` 一律说「没有」（1/9）·`M6` `limit=0` 回「未知」（2/9）·
`M7` 403 也显示额度行（3/9）·`M8` 用完不禁用（2/9）·`M9` 403 也报横幅（1/9）·`M10` 删掉额度跳过那句依据（3/13）·
`M11` legacy `page=0` 回「第 0 页」（3/44）。归档：`docs/operations/mutation-audit.md`（本轮小节）。

## 真机（dev 构建 + 真 Electron 主进程 + 离线回放）

`pnpm build:renderer` + `pnpm build:main` 后 `node scripts/replay-doc-shapes.mjs`（真主进程/IPC/渲染，仿平台只替
「平台那一侧」，回包体是盘点报告真实抓包）。截图在 `docs/superpowers/reports/2026-12-14-doc-shape-adapt/shots/`：

- `new/02-original-new.png`：新形状 → 「公告正文」+「附件（3 页）」，无「第 0 页」；
- `old/02-original-old.png`：同一份内容的旧形状 → 「公告正文」+「第 1/2/3 页」，无「第 0 页」；
- `new/03-cases-new.png`：真 `/similar` 回包 → 「共 197 条」+「最近一家：深圳市永泰节能设备有限公司 · 12-10 00:00」+20 卡；
- `quota/04-quota-quota.png`：`dailyAnalysis{used:5,limit:5}` → 「今日已用完（明日 0 点重置）」+ 生成按钮置灰。

**证据边界**：`/document` 是真抓包（`tender-document-live-34da030f.json`，公告 4 chunk + 附件 37 chunk）；旧形状是
**同一份真文本按旧 wire 重新切分**（一页一条、无 `source`/`status`/`contentGaps`），属推导夹具不是抓包；
`pagesWithoutText` 非空与 `status=missing/outdated` 现网无真样本（盘点报告：12 条有原文全 `[]`），只由单测覆盖；
`/similar`、`/v1/usage` 是真抓包（真 `usage` 没有 `dailyAnalysis`，所以真回放下额度行一行都不显示——预期）。

## 「平台部署后我们不需要再改」：有把握，依据三条

1. 两种形状同时被 parity 钉住（由 `pages[].source` 探测，缺它走旧分支），部署前后走不同分支、都不崩；
2. 新字段全部**只读平台字段**（`page.total` / `basis.band` / `dailyAnalysis` / `pagesWithoutText`），缺失一律不说话，
   没有任何「自己推一版」的兜底——M3/M6 探针正是把它们改回自推，立刻红；
3. 契约已把 `status`、`contentGaps`、`dailyAnalysis` 定义为「一定存在，可为 `[]`/`0`」，`0`/`[]` 都按真值处理，
   不需要等平台改口径。

仍**不做**（等 owner 批）：首屏信息架构与九入口排序、近 N 月窗口参数、平台侧任何改动。
