# 招标雷达 · 资讯（news）读取与已读 + CRM 方向 Desktop 产品草案

- 状态：**草案 v2（docs-only，对齐平台 `contract-draft.md` draft4 + owner 2026-12-25 范围裁决，供 owner 拍板与后续实施拆包；本 PR 不写业务代码/测试/配置）**。
- 基线：Desktop `main@e4453e97`（P1-0..P1-7 已合入；`docs/design/radar-lifecycle-p1/desktop-design.md` 是桌面 P1 唯一口径）。
- 契约依据：`contract-v1.md` v1.1（P1 合并基线，按版本+节号引用）+ 平台 `SparkiiRAG` `docs/design/radar-crm/contract-draft.md` **draft4**（资讯 + CRM 平台侧契约要点，评审稿非实施依据）+ owner 本轮范围裁决。draft4 已回复原「待平台确认」全部条目；本稿不再保留待平台确认清单。
- 引用约定：`P1 设计 §X` 指 `docs/design/radar-lifecycle-p1/desktop-design.md`；`contract-v1 §X` 指 v1.1；`draft4 §X` 指平台 `contract-draft.md` draft4；本仓库路径相对仓库根。
- 硬约束：不写密钥/token/真实账号口令；不改既有 P1 文档；不改业务代码/测试/配置；不自行 merge/rebase 到 main。

---

## 0. 结论摘要（先看这 12 条）

1. **资讯不做生命周期归档**：没有归档页签/只读态/归档字段/deadline sweep；服务端只返回 `status='published'` 且未过 `effectiveTo` 的条目，404 就是下线/不可见。
2. **资讯数据只放内存**：列表与详情不落盘、不建 SQLite 表、不做本地同步 token/delta/后台轮询；刷新=按窗口整页替换；切账号/登出/重启即丢，离线只用本次会话已加载的内存数据。
3. **资讯已读只落本机账号桶**：`newsRead: Record<newsId, RFC3339>`，上限 2000 条、仅 confirmed 账号；不进平台、不写旧 OS 桶/`shared`/`privacy`、不跨设备同步。
4. **资讯读取对齐 draft4**：`newsPaging===true` 时才发参数分支/详情；默认省略 `from/to` 走服务端近 30 天兜底（Asia/Shanghai 切日，桌面不自己算窗口）；`limit` 默认 20、桌面单次自限 ≤ 50（服务端范围 1..100，客户端自限不是服务端上限）、`cursor` 加载更多；信封 `{items, page:{hasMore, cursor?}}`；`from/to` 为 `YYYY-MM-DD` 半开 `[from,to)`；展示按 `published_at` 原值，不做本机时区二次过滤/日期分组；错误码 400 `VALIDATION_ERROR`、404 `NOT_FOUND`（P1 `/v1` 信封，废弃 NEWS_INVALID_QUERY/NEWS_NOT_FOUND）。
5. **能力位定稿**：`/v1/me.capabilities` additive `newsPaging` 与 `crm` 两个布尔，缺省 false（旧服务端 legacy）；桌面先读能力位再决定是否发 `kind`/调 P2 接口/显示 P2 导航；`crm:false` 时整块 P2 CRM 导航与接口都不出现，保留 P1 公告/旧状态 UI。顶层数组防御保留为解析健壮性，**不再作为能力判定依据**。
6. **CRM 信息架构**：保留 `招标雷达` surface 与 P1 公告详情/同步/导入能力，新增二级导航：P2 上线 `招标公告`（默认）、`我的跟进`（原机会工作台，固定 `mine=1`）、`客户`（owner item 364 变更）；机会详情内嵌阶段/结果回填/放弃归档/关联公告/联系人（挂 account）/本地标书项目/时间线（独立端点）；P3 再做全局时间线页、台账页、完整漏斗页、合同审核/知识衔接、报价/平台投标文件/投标记录/多公告合并拆分 UI。
7. **P2 范围（owner 裁决，见 §E.2 Q1）**：`P2-News` + `P2-CRM-A`（机会列表/详情/阶段/结果回填/放弃归档、客户列表详情只读、联系人读写且挂 account、内嵌时间线独立端点、漏斗摘要仅有平台计数才显示、机会导入标书 `opportunityId`）。报价、平台投标文件、投标记录、全局时间线页、台账页、完整漏斗页、合同审核/知识衔接、多公告合并拆分 UI 全归 P3；**P2 不做这些区块，也不显示「平台尚未提供接口」占位**。
8. **阶段冻结 6 值**：`lead/following/bidding/submitted/won/lost`；`lost` 只指未中标，主动放弃走归档（`reason=manual_abandoned`，管理员 `admin`，sweep `deadline_passed`）；按钮可用态**一律照服务端 `allowedNextStages` 渲染**，管理员回退目标单列 `adminRollbackStages`（审计 `opportunity.stage_rollback`、时间线 `stage_changed` payload `rollback=true`），前端不自算状态机/迁移表。
9. **paused 不是阶段**：`paused=true` 只允许 `stage=following`，`stage≠following` 且 `paused=true` 返回 422 `PAUSED_REQUIRES_FOLLOWING`；迁移离开 following 自动 `paused=false`；阶段下拉/筛选/阶段枚举只有 6 值，`following + paused=true` 只显示 `已暂停` 标记；旧服务端降级保留 P1 旧状态控件。
10. **写路径完全复用 P1 机制**：新写接口必须 `If-Match` + `Idempotency-Key`（`PUT /v1/opportunities/:id/stage`、`POST /v1/opportunities/:id/archive|unarchive`、联系人 `POST/PATCH` 等）；沿用 `WriteGate` 只包请求、打开确认模态捕获 `expectedRevision`、每尝试一个 `Idempotency-Key`、409/422 常驻 `DecisionCard`、不自动重放、归档只读卡与 403 文案原句；写成功回包统一字段一次回填（`{id, revision, archiveState, stage, paused, status, allowedNextStages, adminRollbackStages, opportunityId, tenderId?, ownerId?, ownerName?, accountId?, accountMatch?, creditCodeMissing?}`）；无离线写队列、无本地合并、无前端自算可见性/过期/权限；**P2 桌面不加 CRM 本地 SQLite 缓存/离线读**（公告层沿用 P1 缓存离线只读，CRM 在线取、离线不可用+重试）。
11. **客户 Account 是平台实体**：按信用代码或规范化全称精确匹配；别名表可逆；模糊只出「疑似重复 · 待管理员确认」；原始采购人留公告层、`accountId` 只是引用且可为空；默认团队共享、无暗私客户；P2 桌面客户/别名**只读**，不做新建/编辑/合并/疑似重复确认 UI；联系人可读写但**只挂 account**（`GET/POST /v1/accounts/:id/contacts`），`accountId=null` 的机会显示 `该跟进尚未关联客户，暂不能添加联系人` 且无添加入口；`accountMatch`/`creditCodeMissing` 显式进机会/客户卡。
12. **拆表承接 draft4 不变式**：`/v1/tenders/:id` 及 P1 所有子路径继续可用（facade 映射机会）；`project.json.source.targetTenderId` 与 `snapshot` 语义不变、`source.opportunityId` additive；每次机会写只取一个 sequence 号并同值镜像到 opportunity 与所有关联 tender 行（`stage/paused/archiveState/updatedAt`），delta/P1 缓存每条公告都能拿到最新态；机会列表排序 `updated_at DESC, id DESC`（cursor 编码 `(updated_at,id)`；翻页重复按 `opportunityId` 去重、漏行下次刷新修正）；时间线独立端点 `GET /v1/opportunities/:id/timeline`（顶层数组、P2 不分页、不内嵌详情）。

---

## A. 资讯（news）

### A.1 现状基线（可核对事实）

- 现有资讯区是股票行情式横向滚动 `Ticker`：`apps/desktop/agents/tender-radar/surface/components/radar-ticker.tsx`；只滚动前 12 条（`TICKER_MAX_ITEMS = 12`），空数据显示 `暂无动态`，悬停/focus/触摸/页面隐藏暂停动画，`prefers-reduced-motion` 时提供左右翻页按钮。
- 现状数据流：`index.tsx` 的 `loadSettings` 并行调 `client.getUsage()` 与 `client.listNews()`（无参旧接口），只把结果放在内存 state `news`（`index.tsx:283`）；失败写入 `settingsError`（`动态暂不可用：{原因}`），与额度错误共用 `设置读取失败` 卡片；切账号时清空 `news`（`index.tsx:654-657`）。
- 现状点击：`index.tsx:2826-2828` 把 `onOpen` 接到 `setNewsItem`；`:3084` 用 `ConfirmModal` 展示 `title/summary/source · publishedAt`，唯一主动作 `打开原文`（`safeExternalUrl` 无效时 `operationError = 新闻链接无效`）。没有分页、没有详情接口、没有 kind 过滤、没有已读状态、没有离线保留。
- 契约/客户端已有基础：`packages/connectors/src/tender-radar/types.ts:703-735` 已定义旧 `NewsItem`、新 `NewsAdditiveFields`、`NewsDetailItem`、`NewsPage`；`client.ts:510-547` 已有 `listNews`（无参旧分支）、`listNewsPage`（参数分支，当前要求至少一个 from/to/limit/cursor）、`getNews`；`normalize.ts:623-681` 已按分支归一化并剔除 `snapshotKey/rawSnapshot/overrideJson`；相关契约单测已在 `packages/connectors/test/tender-radar-p1-1b-p1-3-contract.test.ts`。
- 缺口：`NewsListQuery` 没有 `kind`；`normalizeNewsPage` 对顶层数组会返回 `{items: [], page:{hasMore:false}}`（需保留数组防御作为解析健壮性，但能力判定必须以 `/v1/me.capabilities.newsPaging` 为准）；renderer 没有消费参数化分支/详情/已读；`/v1/news` 的 403 会落入 P1 整片读 403 分支（draft4 确认沿用同一雷达访问权限，行为一致）。

### A.2 目标契约与能力边界（对齐 draft4）

| 项 | 桌面承接口径 |
|---|---|
| `GET /v1/news` 无参数 | 没有 `from/to/limit/cursor/kind` 任一个时走旧分支不变：顶层数组、近 7 天 20 条、仅旧 7 字段 `id/category/title/summary/url/publishedAt/source`（不加新字段）；0.1.7 兼容 |
| `GET /v1/news` 带参数 | 返回与 P1 `NewsPage` 一致的 `{items:[{id, category, title, summary, url, publishedAt, source, kind, issuer?, channel?, effectiveFrom?, effectiveTo?, revision}], page:{hasMore, cursor?}}`（无顶层 nextCursor/hasMore/total）；`from/to` 为 `YYYY-MM-DD` 半开 `[from,to)`，日期语义按 **Asia/Shanghai（UTC+8）** 切日；`limit` 默认 20、服务端范围 1..100（越界 400 `VALIDATION_ERROR`）；`cursor` 为 P1 opaque keyset（非法 400 `VALIDATION_ERROR`）；`kind=news|policy`（P2 additive，非法值 400 `VALIDATION_ERROR`，`kind` 出现也进入参数分支） |
| 默认窗口（P2 additive） | 参数化且 `from`、`to` 都未传时服务端兜底 `from = now − 30 天`（Asia/Shanghai 切日）；显式传 `from/to` 则按传入值；无参数旧分支仍近 7 天 20 条 |
| `GET /v1/news/:id` | 顶层对象同上字段 + `revision`；历史单条可读（不限时间窗外）；仅 `status='published'` 可读；不存在/ignored 404 `NOT_FOUND`；无权限 403；桌面不展示 `snapshotKey/rawSnapshot/overrideJson`（normalize 已防） |
| 错误码/信封（draft4 定稿） | 沿用 P1 `/v1` 信封 `{"error":{code,message}}`（requestId 按 P1 现有诊断/响应头透传，不新增信封字段）；400 固定 `VALIDATION_ERROR`（含 limit 越界、日期格式错、cursor 非法、kind 非法），404 固定 `NOT_FOUND`；**废弃** draft3 的 `NEWS_INVALID_QUERY`/`NEWS_NOT_FOUND` |
| 能力探测（定稿） | `GET /v1/me.capabilities` additive 布尔 `newsPaging` 与 `crm`，缺省 false（旧服务端 legacy）。桌面先读能力位：`newsPaging !== true` → 只调无参 `listNews()` 旧分支，不调参数分支/`/v1/news/:id`/不发 `kind`；`newsPaging === true` → 允许参数分支（含 `kind`）与详情。**顶层数组防御仅作解析健壮性**（如仍收到数组按旧 7 字段容错展示、不折成空页，但不改能力位/不据此决定是否请求参数分支），**能力判定只看 `newsPaging` 位**（旧服务端会忽略未知参数并回旧顶层数组） |
| 权限 | draft4 确认沿用 `/v1` 两道闸（user token + radar access），与 P1 同权限；401 清票引导重登；读 403 走 P1 §3.5 整片分支、不清登录令牌；写接口不存在（资讯只读） |
| ETag/304 | 仅可选优化：资讯非同步读取，不做本地持久缓存；桌面可用同页同参数 ETag 复用内存响应，换筛选/cursor/账号立即丢弃；不得把 304 当空数据，不得写 syncToken |

### A.3 默认时间窗、请求参数与分页

- 常量：`NEWS_PAGE_LIMIT = 20`、`NEWS_CLIENT_LIMIT_MAX = 50`（**桌面侧客户端自限，不是服务端上限；服务端范围 1..100**）、`TICKER_MAX_ITEMS = 12`（保持现状）。桌面**不计算 30 天窗口常量**，不自己算 7 天/30 天时间戳。
- 首次加载（`newsPaging===true`）：省略 `from`、`to`（走服务端近 30 天兜底，Asia/Shanghai 切日）、不带 `kind`、`limit=20`（`limit` 属于参数开关，确保进入参数化分支，而不是无参旧分支）、不带 `cursor`；若将来 UI 提供显式窗口（P2 暂不做日期选择器），`from/to` 必须原样发送 `YYYY-MM-DD` 字符串，由服务端按 Asia/Shanghai 解释半开区间，桌面不做本机时区换算/二次过滤/日期分组。旧分支（`newsPaging !== true`）仍无参 `listNews()`（近 7 天 20 条）。
- 加载更多：复用首次参数（默认省略 from/to）与 `limit=20`，带上一页 `page.cursor`；`page.hasMore=false`、`cursor` 缺失、`cursor` 与上次相同或新页无新增 id 时停止并标已到底。桌面请求常量固定为 20（≤ 客户端自限 50），UI 不提供自定义 limit，也不做「用户输入超限再截断」——服务端若返回 400 `VALIDATION_ERROR`，按参数错误常驻可读提示、不重试、不显示空态。
- 不本地重排、不按 id 排序；追加时按 id 去重但保留服务端顺序；信封无 `total` 字段，桌面不显示也不编造总数，只显示 `已加载 N 条`/`已显示全部（N 条）`。
- 展示按服务端 `publishedAt` 原值/时间戳展示，**不做本机时区二次过滤/日期分组**（不把日期字符串截成本地日期做筛选）；窗口边界与排序完全以平台返回为准。
- 切账号（P1 `account-changed` 路径）：递增阅读 epoch，清空内存 `news`、已加载页/cursor/filter、详情状态与已读映射，再按新账号 confirmed 状态与能力位重载；旧账号晚到的响应不得覆盖新账号（沿用 P1 N-A 守卫，`index.tsx:654-660,849-864` 已有同类 epoch 模式）。刷新=按窗口整页替换（清空旧页）。

### A.4 界面行为

**1) 顶部跑马灯（现有 `Ticker` 保留）**

- 位置/形态不变：左端状态点 + `产业动态`，横向跑马灯展示当前首屏前 12 条（`news.slice(0,12)`），空/加载/错误分开（见 A.6）。
- 入口扩展：label 区域（或右侧 `查看全部`）可点击打开「动态面板」；面板列出当前已加载的全部条目。`kind` 过滤仅在 `newsPaging===true` 时显示，条件 `全部 / 政策 / 新闻`（值 `policy`/`news`，非法值不会由桌面发出）；切换过滤时重新从首屏请求（省略 from/to 走 30 天兜底、带 `kind=policy|news`、`limit=20`、无 cursor；重置列表与 cursor）。
- 跑马灯项点击打开单条详情（与现状一致入口，不再直接只弹「打开原文」）；跑马灯本身不展示已读/未读复杂态，未读数只在 label 旁以 badge 显示（`未读 N`，仅当 `newsPaging===true` 且已读状态已成功读取时；读不到就不显示 0）。

**2) 动态面板（P2 新增，surface 内浮层/抽屉，不新增壳层路由）**

- 头部：`产业动态`、kind 过滤（`newsPaging===true` 时）、`刷新`、`关闭`；刷新中按钮 `刷新中…` disabled。
- 列表行：`[kind/category 徽标] 标题`、次行 `source/issuer · publishedAt（服务端原值解析展示）`；未读条目前有圆点或 `未读` 徽标（仅在已读状态已加载时显示，不把「读不到已读状态」显示成未读/已读）；点击行打开单条详情并标记已读。
- 底部：`hasMore && cursor` 时显示 `加载更多`（loading 时 `加载中…` disabled）；加载更多失败不清空已加载行，底部常驻行 `加载更多失败：{原因}` + `重试` + `关闭`（`shared/feedback` 的 `DecisionCard` 或固定槽位，不自动消失）；已到底显示 `已显示全部（{N} 条）`。
- 空态：成功且无数据 `当前时间窗内没有动态` + `刷新`；过滤后无数据 `没有「政策」动态` + `查看全部`；400 `VALIDATION_ERROR` 显示 `动态查询参数无效：{可读原因}` + `关闭`（不是空态）。
- 旧服务端/能力未确认（`newsPaging !== true`）：面板仍可列出无参旧接口返回的最多 20 条（近 7 天）；不显示 kind 过滤、不显示加载更多，提示行 `当前平台只支持最近 7 天的动态列表`；详情只读本地列表字段（不调 `/v1/news/:id`）。

**3) 单条详情（复用现有模态/浮层骨架，不改路由）**

- 打开即展示列表已知字段（标题、category/kind、summary、source/issuer、publishedAt），`newsPaging===true` 时同时发起 `GET /v1/news/:id`：加载中固定 `StatusSlot` `正在读取动态详情…`；成功后用详情覆盖/补全 `issuer/channel/effectiveFrom/effectiveTo/kind/revision`（不显示 revision）。失败不清空已知内容：
  - 404 `NOT_FOUND`：常驻 `DecisionCard`（或详情内固定错误行）`这条动态已下线或不再可见`，不显示网络错误文案、无重试按钮（可关）。
  - 403：按 P1 读 403 统一分支（见 A.2）；401：引导重新登录；400 `VALIDATION_ERROR`（参数/ID 非法）：常驻可读错误 + `关闭`；5xx/离线：保留列表字段 + 常驻 `详情读取失败：{原因}` + `重试`（手动）+ `关闭`。
- 字段展示：标题；`category`/`kind` 中文标签；`summary` 多行保留（空时 `平台未提供摘要`）；`source`/`issuer`/`channel` 有则显示（`来源：… · 发布方：… · 渠道：…`）；`publishedAt` 按服务端原值展示；`effectiveFrom/effectiveTo` 有则显示 `生效时间：{from} 至 {to}`（只缺一段就只显示已知一段；都不显示），**不计算「已生效/已过期」业务结论**；缺字段（旧服务端/旧项）不显示该行、不写「未知」占位（空缺字段与 null 分开，遵守证据规则）。
- 动作：`打开原文`（仅当 `url` 非空且通过 `safeExternalUrl`；否则 disabled + title `平台未提供原文链接`；URL 非法给 `新闻链接无效`，沿用现有）；`标为未读`（已读后显示；只改本地已读状态）；`关闭`。
- 打开详情即标记已读（写账号桶本地状态，成功后才在 UI 确认已读；写失败见 A.5）；`标为未读` 只删该条本地已读记录。已读状态与外部「打开原文」成功与否解耦，不因为外链失败回滚已读。

### A.5 已读状态（本地账号桶，定稿）

**约束**：已读状态不能只在内存；但资讯内容不落盘、已读状态不上平台、不写入旧 OS 桶/`shared`/`privacy`。

- **存储位置（定稿）**：当前 confirmed 账号桶 `personal/accounts/<accountKey>/store.json` additive 字段 `newsRead: Record<newsId, RFC3339>`：
  ```json
  {
    "newsRead": {
      "<newsId>": "<RFC3339 读取时间>"
    }
  }
  ```
- **校验/上限**：键满足 `safeLocalId`（复用 `tender-radar-personal-store.ts` 的 id 规则）；时间 RFC3339 合法；单桶最多 `NEWS_READ_MAX = 2000` 条（超限按读取时间升序裁剪最旧，保留最新；读取时丢弃非法条目，不因单条坏数据丢弃整桶）；空对象可省略/归一化为 `{}`；不含联系人/正文，不需要隐私拦截；JSON 体积上限沿用 agent-data 单文件 8MB 约束。2000 条覆盖 30 天窗口滚动且不无限增长。
- **账号规则**：只对 `resolveAccount().state === 'confirmed'` 写入；`local`（无票 loggedOut）不展示资讯、不写旧桶；`unconfirmed` 拒绝读写（返回 `IDENTITY_UNCONFIRMED`，文案沿用 `当前账号尚未确认，请联网后重试`），UI 显示 `正在确认账号…`。账号登出/切换时账号桶保留但不可见，同账号重新登录后恢复已读；不迁移、不复制、不写入 `shared`。
- **主进程 local actions**：`radar.news.read.get`（返回当前账号 `newsRead`，不含 userId 原文）、`radar.news.read.mark`（`{id, readAt}`，原子 upsert 单键 + 裁剪）、`radar.news.read.unmark`（原子删键）；全部走账号桶 `personal.mutate` 的 fenced 原子写，失败不静默。`personal.load` 合并视图需保留并返回 `newsRead`；所有账号桶重写路径（migration copy/手动增删商机/批注保存/草稿保存/`personal.archive` 的当前桶操作等）必须保留 `newsRead`，防止被旧 `parseAccountStore` 白名单重建时丢掉（P1 §2.3 的教训）。渲染层 `surface/personal-store.ts` `normalize` 同样放行并校验。
- **UI 语义**：已读状态只有收到主进程返回/写入成功后才更新；本地写失败时显示常驻提示 `已读状态未保存到本机`（`shared/feedback`），不把未保存状态伪装成已保存；读失败时列表不显示未读圆点/未读计数（「未加载」不是「全部未读」）。
- **保留/清理**：保留最近 2000 条；不提供「清空已读」入口（如需，P3 再加）；账号桶显式清除时才删除。

### A.6 加载/空/错/离线状态（逐条文案）

| 状态 | 触发 | 显示（不改用系统原生弹窗，错误常驻手动关闭） |
|---|---|---|
| 加载中（首次） | 参数化或旧分支请求在飞 | ticker：保留现有形态，label 状态点 busy + 文案 `正在加载动态…`；面板内 `正在加载动态…`；**不显示 `暂无动态`** |
| 成功空（参数化） | 请求成功且 items 为空 | ticker `暂无动态`；面板 `当前时间窗内没有动态` + `刷新` |
| 成功空（旧分支） | `newsPaging !== true` 无参旧接口成功且为空 | ticker `暂无动态`；面板 `暂无动态` + `刷新` |
| 当前离线（有内存数据） | 网络失败/超时且本会话已加载过 | 保留内存条目；ticker 状态点 warn + `离线`；面板内固定 `离线 · 显示本次会话已加载的动态`；不用「加载失败」冒充 |
| 当前离线（无内存数据） | 网络失败/超时且从未加载/重启后 | ticker 空态 `离线，动态需联网查看` + `重试`（固定槽位/行内动作，不把平台回答成「暂无」）；面板同文案 |
| 平台报错 5xx | 服务端错误 | ticker 保持上次成功内容（若有）；状态条/面板常驻 `动态暂不可用：{describeFailure 文案}` + `重试` + `关闭`；不写进 `设置读取失败/额度` 卡片（把 usage 与 news 错误解耦） |
| 429 | 频率限制 | 常驻 `操作太频繁了，请稍后重试` + `关闭`，保留已加载数据；尊重 Retry-After |
| 401 登录失效 | 平台票失效 | 沿用 P1 全局 `平台登录已失效，请重新登录` 持久提示，清票/引导登录；资讯不落盘，重新登录后重拉（本次会话未提交的内存内容不承诺保留） |
| 403 无权限 | 读 403（与雷达同权限） | 沿用 P1 §3.5 整片读 403 分支；ticker/面板不显示空态 |
| 400 `VALIDATION_ERROR` | 参数非法（limit/日期/cursor/kind） | 常驻 `动态查询参数无效：{可读原因}` + `关闭`；不重试、不显示空态；不截断用户输入（UI 不提供自定义 limit/日期选择器） |
| 详情 404 `NOT_FOUND` | `/v1/news/:id` 404 | 详情内 `这条动态已下线或不再可见` + `关闭`；无重试、无网络文案；列表项保留（直到下次刷新自然消失，不本地伪造删除） |
| 旧服务端 / 能力未确认 | `/v1/me` legacy / `newsPaging !== true`（解析防御：若意外收到数组仅容错展示旧 7 字段，不折成空页、不改能力判定） | ticker 用旧 7 字段展示前 12 条；点击走本地详情（无 `/v1/news/:id` 请求、无 kind 过滤/加载更多）；不显示「已同步」类缓存状态；单次提示 `当前平台只支持最近 7 天的动态列表`（面板内，非模态） |

- 重试口径：资讯是非同步 GET，不进 P1 `RadarSyncCoordinator`；传输层沿用 P1 §3.7 非同步 GET 单层策略（默认最多 1+2 次 HTTP），渲染层 `maxRetries=0` 不叠加；无后台自动轮询/无定时刷新；用户点重试/刷新才再发起。
- 所有提示只用 `shared/feedback` 四渠道（`StatusSlot`/`NoticeToast`/`DecisionCard`/`PayloadDialog`）；浅色/深色按 `--fb-*` 令牌验证对比度；错误不自动消失、必须手动关闭；不调用 `alert/confirm/showMessageBox`。

### A.7 资讯明确不做

- 不做归档、归档字段、归档页签、归档只读态、deadline 自动清理/复用商机 sweep。
- 不落盘资讯列表/详情（无 SQLite 表、无本地文件缓存）；不做本地同步 token、delta、增量游标、后台轮询/SSE/推送、离线写。刷新=按窗口整页替换。
- 不做服务端已读状态、跨设备同步、未读通知/桌面 toast 提醒。
- 不做收藏/素材/进知识库（归以后的新实体）；不做摘要生成/AI 改写；不内嵌原文 webview，只通过 `safeExternalUrl` 打开系统浏览器。
- 不做新闻源管理/启停/新增（管理台职责，桌面只读）；不做全文搜索、自定义日期范围选择器、排序切换、多选批量操作。
- 不自己计算 30 天/7 天窗口（默认省略 from/to 走服务端兜底）；不做本机时区二次过滤/日期分组；不收自定义 limit/不截断用户输入（UI 固定 20，客户端单次自限 ≤50）。
- `newsPaging !== true` 前不发送 `kind`、不调用参数分支/`/v1/news/:id`；不猜 kind 枚举之外的值；不把旧服务端数组响应当成「空页」，不显示假已同步/假已读。

---

## B. CRM 方向：信息架构与导航

### B.1 数据主轴与术语（先消歧）

| 概念 | 平台实体 | 桌面展示/职责 |
|---|---|---|
| 客户 | Account | 采购方主体；默认团队共享；信用代码/规范化全称精确匹配；别名表可逆；模糊只出「疑似重复 · 待管理员确认」；不存暗私客户；P2 桌面只读 |
| 项目 | Project（客户/采购项目） | 平台项目层；**与桌面「标书项目」同名不同物**，界面文案凡指 bid-writing 工作区一律写「标书项目」，CRM 层写「采购项目」或只在详情显示项目字段 |
| 公告 | Tender | 不可变、版本化事实（原文/附件/内容版本 `contentVersion`）；原始 `purchaser` 采购人字符串永久留在公告层；`accountId` 只是引用（可空） |
| 机会 | Opportunity | 销售机会，可关联多条公告；阶段 `stage`、`paused`、归档、负责人/认领、结果挂在机会层；`opportunityId`/`stage`/`paused` 只加不改 |
| 投标 | Bid / 标书项目 | 投标动作/平台投标文件与投标记录归 **P3**；P2 仅保留本地标书写作 `project.json` 与公告/机会的衔接（`targetTenderId` + additive `opportunityId`） |
| 报价 | Quote | P3；P2 桌面不做报价区块，不显示占位 |
| 合同/审核 | Contract/Review | 现有合同审核智能体；P3 做衔接入口，P2 内嵌不做 |
| 知识 | Knowledge | 现有知识库/记忆；P3 才谈「素材进知识」 |
| 活动时间线 | Timeline | 平台事件投影（`GET /v1/opportunities/:id/timeline`，顶层数组，P2 不分页）；贯穿公告/机会/阶段/归档/联系人/批注/导出等；服务端排序 `occurredAt DESC, id DESC` |

### B.2 导航与页面演进（P2 vs P3，按 owner 裁决）

**总原则**：不改壳层（顶栏/左栏/会话模型）；在 `tender-radar` surface 内、跑马灯下方增加二级导航；保留 P1 的公告列表同步缓存、公告详情页、导入标书与账号归属规则。**默认页永远为 `招标公告`（`announcements`）**，不再由 `crm` 能力位切换默认页，也不在首次挂载/切账号/重挂载时强制改写到「我的跟进」：

- `/v1/me.capabilities.crm === true`：显示三个二级导航 **`招标公告`（默认）/ `我的跟进` / `客户`**；`招标公告` 是完整 P1 公告事实流（搜索/归档活跃分段/本机手动商机/旧状态可达）；`我的跟进` 仅列已认领/我负责的跟进（服务端 `mine=1`，未认领只在招标公告出现）；`客户` 进入客户只读页（联系人新增/编辑只在客户详情）。
- `crm !== true`（缺省/false/旧服务端）：**整块 P2 CRM 导航与接口都不出现**，默认仍是 P1 公告列表与旧状态 UI（legacy 降级明确，单 tab 不渲染 tab 条/不显示空壳页/不调用 P2 接口）。

> **IA 契约变更（owner item 364，2026-12-28 裁定，2026-12-29 实施）**：原「`机会` 默认工作台 / `公告` / `客户`」改为「`招标公告`（默认）/ `我的跟进` / `客户`」；默认页从 `机会` 改为永远 `招标公告`；`我的跟进` 固定服务端 `mine=1` 只列已认领/我参与的记录，零认领空态固定文案 `还没有在跟的商机。在「招标公告」里认领一条，它会出现在这里。` + `[去招标公告]`（不显示空表）。公告 Tab 的 h1/表头/空态/aria 统一为招标公告语义（不再叫「商机/机会」）；公告详情默认 Tab 改为「招标原文 / 公告要点」（`original` 首选），Tab 顺序 `original → team → personal → attachments → cases`，切公告保持当前 Tab 不强制重置为团队详评；详情页去掉左侧 mini-list（用返回+上/下条替代），`.detail-view` 上限 1680、`.report-wrap` 不再 1180 封顶，团队详评正文列限宽 760，导入标书入口前置到头部动作区并复用 `BidImportSlot`。

| 入口/页面 | 阶段 | 内容与验收要点 |
|---|---|---|
| `我的跟进`（原机会，非默认，P2） | P2 | 平台机会列表（固定 `mine=1`，仅已认领/我负责；未认领只在招标公告出现）（`GET /v1/opportunities?scope=active|archived|all&stage=&from=&to=&limit=&cursor=`）；列：阶段徽标（`following+paused=true` 附 `已暂停` 标记）、机会标题、客户名或 `未关联客户`、关联公告数、负责人/认领、更新时间（与排序字段一致）；筛选：阶段 6 值、客户、关键词（固定 `mine=1`，无「仅我负责」开关）；归档独立分段 `活跃/已归档`（复用 P1 视觉与只读语义，不出现 paused 阶段）；排序 `updated_at DESC, id DESC`，cursor opaque、翻页重复按 `opportunityId` 去重、漏行下次刷新修正；顶部阶段漏斗摘要条**仅平台提供计数时**显示并标 `平台统计`，否则隐藏（不显示假数/不前端自算）；`加载更多` 服务端分页，不编造总数 |
| `招标公告`（默认，P1 列表保留并重做层级） | P2 | 现有 `RadarList` 行为/搜索/归档分段/已移除计数条/已导入打开保持；h1/表头/空态/aria 为招标公告语义（不再叫「商机/机会」）；行以公告事实（标题/采购人/截止/预算/匹配度/状态）为主，阶段徽标作为次级入口跳「我的跟进」详情；截止本地化短格式（`MM-DD HH:mm`）不折行；继续显示「本机手动商机」与范围切换（仅本机范围，不进机会/客户/漏斗统计）；P1 搜索/筛选/日期沿用 P1 口径 |
| 机会详情（P2） | P2 | 见 §B.3：阶段（按 `allowedNextStages`/`adminRollbackStages`）、结果回填、放弃归档、关联公告、联系人（挂 account）、本地标书项目、内嵌时间线（独立端点）、批注/详评跳转；归档只读横幅复用 P1；**不包含报价/平台投标文件/投标记录区块** |
| `客户` 列表/详情（P2，只读） | P2 | 客户列表（`GET /v1/accounts`）：显示名、统一社会信用代码（平台给了才显示）、别名数、关联机会数（平台字段或详情内页）、`疑似重复 · 待管理员确认` 只读标签；搜索走平台查询 `q`；无本地新建/编辑/合并按钮。客户详情（`GET /v1/accounts/:id`）：客户信息/别名只读、关联机会列表、该客户联系人（可读写）、`accountMatch`/`creditCodeMissing` 提示、原始采购人说明；**客户详情不做客户级时间线聚合**（P2 平台只有机会时间线，时间线在各自机会详情内；P3 再做全局时间线） |
| 阶段漏斗摘要（P2）/ 阶段漏斗页（P3） | P2 摘要 / P3 页面 | P2：机会页顶部仅平台计数时显示（各阶段计数/可点击筛选）；P3：独立漏斗页（趋势/转化/按负责人，需平台聚合接口）；**任何情况下不用已加载局部页自算平台总数** |
| 活动时间线（机会详情内 P2 / 全局页 P3） | P2 机会内嵌 / P3 全局 | P2：机会详情消费 `GET /v1/opportunities/:id/timeline`（顶层数组、不分页），沿用 P1 事件形状与未知 kind 降级、不本地重排；P3：全局时间线入口（跨客户/机会/公告，按实体/操作者/类型/日期筛选） |
| 报价、平台投标文件、投标记录（P3） | P3 | P2 桌面不做这些区块、不显示「平台尚未提供接口」占位；P3 按平台契约再接入 |
| 多公告合并/拆分 UI（P3） | P3 | 多公告机会的展示/导入按平台归并结果展示；前端合并/拆分 UI 全部 P3/平台管理台，P2 不做 |
| `台账`（P3） | P3 | 投标/合同/导出台账列表与导出（平台提供台账数据；P2 不做假台账，现有导出仍走 P1 详情/导出流程） |
| 合同审核 / 知识衔接（P3） | P3 | 机会/投标 → 合同审核会话、知识素材的显式入口；P2 只保留现有标书写作/合同审核助手入口，不做数据自动沉淀 |

**现有列表/详情/导入标书的演进**：

- `RadarList`：语义从「公告=商机」演进为「招标公告事实流」+ 新增 `我的跟进` 工作台；P1 的搜索/筛选/归档/移除提示/已导入打开全部保留；不把机会层的阶段/客户合并逻辑塞进公告缓存行；公告行可显示平台给的 `stage`/`paused` 徽标（只读），点击机会跳转到机会详情。
- `RadarDetail`：保留为公告详情（原文/团队详评/批注/附件/时间线/相似案例/导入标书），入口可从我的跟进详情的「关联公告」打开；默认 Tab 为「招标原文 / 公告要点」；不再有左侧 mini-list；机会详情不是第二套公告事实页，不复制公告原文/附件/详评。
- 导入标书：`bidImportTender` 流程与 P1 §8 完全不变（`targetTenderId` 判重、账号归属、旧 local 认领、`snapshot`、打开已有项目零网络）；机会转派/客户归并不改已有标书项目的账号归属；机会详情内新增 `标书项目` 区块，显示已导入项目并可打开/导入（多公告机会需先选公告，见 §C.4）。

### B.3 机会详情页（P2 核心）

**页面骨架（从上到下，归档横幅固定保留在流内固定位置，不挤布局；无报价/平台投标文件/投标记录区块）**：

1. **头部**：机会标题、客户名（可点击进客户详情；`accountId=null` 时显示 `未关联客户`）、阶段 pill（`following+paused=true` 时附 `已暂停` 标记）、`已归档` 徽标（若有）、负责人/认领信息（显示名规则沿用 P1：优先本地已知 `ownerName`，否则「已认领（其他成员）」，不渲染短 userId）、更新时间；右侧 `刷新`（或随详情自动刷新）。
   - **客户匹配提示（显式进卡）**：按 `accountMatch` + `creditCodeMissing`（读字段亦可能写作 `credit_code_missing`）展示：`exact_credit` 显示 `客户按统一社会信用代码精确匹配`；`exact_name` 必须显示固定文案 `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`；`created` 显示 `客户由平台按名称新建，待管理员核实/可归并`；`creditCodeMissing=true` 追加 `统一社会信用代码缺失` 小标记。`accountMatch=null`（未关联客户）不显示匹配提示，不编造。
2. **归档固定横幅（仅 archived）**：复用 P1 `ARCHIVED_BANNER_NOTE` 原文与样式（含「不能认领、推进状态或生成新详评」；如后续要统一改「阶段」属全局文案变更，不在本稿私改）。归档原因显示映射：`manual_abandoned` → `主动放弃`、`admin` → `管理员归档`、`deadline_passed` → `截止已过（自动归档）`；P1 旧服务端 `manual` → `管理员归档`（兼容兜底）。归档结果回填前提示复用 P1 未认领文案 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（仅在 `claimedBy` 为空 + 归档态显示，不依赖当前账号角色/ID）。
3. **阶段卡（写入口，唯一走 `PUT /v1/opportunities/:id/stage`）**：
   - 显示当前阶段（`线索/跟进/投标中/已投标/已中标/未中标`）+ `paused` 标记（仅 `stage=following && paused=true` 显示 `已暂停`，不是阶段值/筛选/下拉项）；归档态阶段入口只剩结果回填允许项。
   - **按钮可用态只照服务端**：正常迁移目标只渲染 `allowedNextStages` 中的阶段（只读/归档时服务端只给允许回填的赢/输或空数组）；管理员回退目标单列 `adminRollbackStages`（普通用户恒 `[]`；非空时单列分组/菜单 `管理员回退`，确认框注明将记录审计 `opportunity.stage_rollback` 且时间线 `payload.rollback=true`）。**不硬编码迁移表、不自算谁能回退。**
   - 写入口要求：点击目标阶段/管理员回退 → 打开 `ConfirmModal`（捕获 `expectedRevision = opportunity.revision`、`expectedArchiveState`、预生成 `idempotencyKey`；若管理员选 `adminRollbackStages` 目标，文案注明回退审计）→ 确认时先同步 `WriteGate.acquire(key)` 再发请求，同一拍连点 N 次只发 1 次；请求 `PUT /v1/opportunities/:id/stage`，body `{stage, paused?, note?}`，必带 `If-Match: W/"<expectedRevision>"` 与 `Idempotency-Key`；成功后按统一回包一次回填（见 §C.2/D.1），不做二次 GET；失败保留输入并按 P1 冲突/归档/权限/失败卡处理，不自动重放。
   - `paused` 规则：`paused=true` 只能与 `stage=following` 组合；`stage≠following` 且 `paused=true` 服务端 422 `PAUSED_REQUIRES_FOLLOWING`；迁移离开 following 平台自动 `paused=false`。桌面不提供暂停/恢复的独立写按钮，除非服务端把对应目标放进 `allowedNextStages`（按 platform 下发为准）；收到响应/详情含 `paused` 时只更新 `已暂停` 标记。
   - 阶段确认文案表（动作即事实，不写「只改一个字段」除非确实没有附加项）：
     | 动作 | 标题 | 正文 | 主按钮 |
     |---|---|---|---|
     | 推进/更改阶段 | `更新机会阶段` | `把阶段改为「{阶段中文}」。阶段变更会同步平台商机状态；不新建分析、不改公告原文。` | `确认更新` |
     | 管理员回退 | `管理员回退阶段` | `将把阶段回退为「{阶段中文}」，本次回退会记录审计，并在时间线标记为管理员回退。` | `确认回退` |
     | 结果回填（won/lost） | 归档行标题随目标切换：won → `回填中标结果`；lost → `回填未中标结果`；活跃行沿用 P1 `更新跟进状态`（如 P2 要把活跃结果也统一叫「回填中标结果」，属全局文案决定，不在本稿私改） | 归档行沿用 P1：`把结果回填为「{已中标/未中标}」；归档商机只能回填中标或未中标结果，其它状态不可改。`；活跃行沿用 P1：`把跟进状态改为「{label}」，可附一条结果说明（≤4000 字）。不新建分析、不改商机其它内容。` + 可选 `结果说明（选填，≤4000 字）` textarea | `确认回填` / `确认更新`（按 P1 对应文案） |
     | 放弃并归档 | `放弃并归档` | `归档后仅支持回填中标/未中标结果、追加批注、提交反馈与导出；不能推进阶段、认领或生成新详评。`（复用 P1 归档写矩阵文案，不承诺可恢复） | `确认归档` |
   - 阶段标签与旧字段：见 §C.1 映射表。`lost` 只表示未中标；「主动放弃」不提供 `lost` 选项，走 `放弃并归档`（`POST /v1/opportunities/:id/archive`，`reason=manual_abandoned`）。
4. **结果回填区**：
   - `回填中标结果 / 未中标结果` 动作（也由阶段按钮选择 `won`/`lost` 触发同一确认）；结果说明按 P1 规则：先 trim 再按 Unicode 码点 ≤4000 本地预检（不设 HTML 原生 4000 截断），超限阻断请求数 0 显示 `结果说明不能超过 4000 字`；服务端 400 兜底；`note` 放新接口 body；若旧服务端降级走 P1 facade `/status` 则保持 P1 `exactKeys(['status','note'])`。
   - 新端点状态机：active 态正常迁移 `lead→following；lead/following→bidding；bidding→submitted；submitted→won|lost`，未到 submitted 直跳 won/lost 服务端 409 `STAGE_TRANSITION_INVALID`（按钮按 `allowedNextStages` 渲染，正常不会出现非法按钮）；归档态例外允许 owner/管理员从任意 stage 直接回填 `won/lost`（`allowedNextStages` 体现）。旧 `PUT /v1/tenders/:id/status` 写 `won/lost` 豁免新状态机（active 任意 stage→won/lost 仍 200、审计 `legacy=true`），`STAGE_TRANSITION_INVALID` 只用于新端点；桌面 P2 新端点不依赖旧豁免，仅 legacy 旧服务端降级走旧 `/status`。
   - 归档态：仅 `won/lost` 回填可提交（owner/管理员服务端裁决）；其余阶段入口按 `allowedNextStages` 不可用 + 文案 `已归档 · 仅可回填中标/未中标结果`；普通成员 403 按 P1 专属文案常驻卡，请求数 1、不重试。**P2 不显示投标记录/平台投标文件区块，也不显示占位。**
5. **关联公告区（N 条）**：
   - 每条公告卡片：标题、采购人原始字符串、截止、`contentVersion`、公告可见/移除状态（来自 P1 facade/removed 机制；归档是机会层状态，不在公告层伪造）；点击打开 P1 公告详情（公告原文/附件/批注/详评/相似案例/导入标书）。
   - 多公告机会显示 `多条公告由平台归并到同一机会` 说明（只读）；P2 桌面**不提供**前端合并/拆分公告操作（归 P3/平台管理台）。
   - 公告层原始 `buyer` 与机会的 Account 名称可能不同：同时显示时用 `客户：{account 显示名}` 与公告卡内 `采购人：{原始 buyer}`，并提示 `原始采购人保留在公告中，客户归并由平台完成`。
6. **联系人区（平台联系人，挂 account）**：
   - **`accountId=null`（未关联客户）**：固定提示 `该机会尚未关联客户，暂不能添加联系人`；**不显示添加入口**，不调用联系人接口；P2 不提供关联/建客户入口（由管理员在平台管理台归并/补关联）。
   - 已关联客户：数据来自 `GET /v1/accounts/:id/contacts`（opportunity 详情可带联系人摘要，但写只走 account 维度；**不存在 `/v1/opportunities/:id/contacts`**）；列表显示平台返回字段（`name` 必填，`title/phone/email/wechat/is_primary/note` 可选——按平台权限/脱敏策略原样展示，桌面不再二次脱敏/拼装，也不在日志/错误文案打印联系方式值）；排序 `created_at ASC, id ASC`（服务端顺序）；空态 `还没有联系人` + `添加联系人`。
   - 新增/编辑走平台写接口：`POST /v1/accounts/:id/contacts`、`PATCH /v1/contacts/:id`（删除等其余写按平台端点与权限）；必带 `If-Match` + `Idempotency-Key`（按实体 revision 捕获）；提交前用 `ConfirmModal` 或 surface 内表单；成功后按平台写回包 `{id, revision, name, ...实体字段, updatedAt}` 一次回填并保持服务端顺序；失败保留输入，403/409/428 走 P1 复用卡片；归档机会默认不显示破坏性联系人操作，具体可写性由平台返回/服务端裁决（桌面不自行按角色推断）。
   - **本地联系人隔离**：既有本机密封联系人（`local-contact-card`，只在本机）不自动上传、不与平台联系人合并；若某机会/公告仍有本机联系人，折叠显示在 `本机联系人（仅本机）` 区块，保留删除本机联系人的现有流程，文案 `本机联系人不会自动同步到平台客户；需要共享请在平台联系人中重新录入`（不提供一键上传，避免隐私越权）。
7. **标书项目区（仅本地标书写作衔接）**：
   - 按 `source.targetTenderId` 与 additive `source.opportunityId` 查找当前账号标书项目（沿用 P1 账号归属与判重；找不到显示未导入），提供 `已导入标书 · 打开`（零雷达网络）与 `导入到标书写作`（多公告机会先选具体公告，`targetTenderId` 始终是真实公告 id，不合成 opportunity id）。
   - **不做平台投标文件区块/上传/占位**（P3）；不自动上传本地标书文件。
8. **活动时间线区（P2 内嵌，独立端点，不由详情内嵌 `timeline[]`）**：
   - 消费 `GET /v1/opportunities/:id/timeline`（**顶层数组、P2 不分页**）；事件形状沿用 P1 `{id, kind, occurredAt, title, detail?, actor?, payload?}`（不是 `{at, actor:{id,name}}`）；排序 `occurredAt DESC, id DESC`，桌面不本地重排；事件 id 原样作 key（旧四类 + 新事件 `stage_changed`/`opportunity_archived`/`opportunity_unarchived`/`account_linked` 等）。
   - 内容 = 关联 tender 的时间线事件 ∪ 机会级事件；既有 `GET /v1/tenders/:id/timeline` 保留并同样包含关联机会的机会级事件（同事件 id）；归档机会 200 可读；不存在/不可见 404（按不可见处理，不冒充网络错误）。
   - 事件渲染复用 P1 并补充新事件：
     - `annotation`（含 `payload.deleted=true` 显示 `已删除` 不显示编辑/删除入口）、`analysis`、`feedback`、`export`、`attachment`、`archived`/`restored`、`released`、`version`/`claim`/`job`/`followup`；
     - `stage_changed`：payload `{from, to, pausedFrom, pausedTo, rollback:bool, note?, tenderId}`，显示阶段变化，`rollback=true` 时加 `管理员回退` 徽标；
     - `opportunity_archived`：payload `{reason, previousStage, archiveStateBefore, archiveStateAfter, tenderId}`，原因按 `manual_abandoned/admin/deadline_passed` 中文映射（旧 `manual` 兜底管理员归档）；
     - `opportunity_unarchived`：payload `{previousReason, stage, tenderId}`；
     - `account_linked`：payload `{accountId, accountMatch, creditCodeMissing, previousAccountId?}`，显示已关联客户，可按 `accountMatch` 显示匹配说明（不展示技术 code 原文）；
     - 旧 `/status` 写保持 P1 既有状态事件，不另发 `stage_changed`（避免双事件；若平台/时间线出现两条按服务端为准，桌面不去重合并）；
     - 未知 kind：不丢弃该事件、不得让整条时间线渲染失败，按 P1 兜底显示（actor + 时间 + 通用「其他动态」文案）。
   - 空态 `还没有活动记录`（仅成功空数组时）；加载失败常驻 `时间线读取失败：{原因}` + `重试`（保留已知内容，不冒充空）。
9. **P1 能力跳转（不复制）**：提供指向关联公告详情的入口查看 `团队详评/批注/原文/附件/历史 L3/相似案例`；机会详情本身不新建另一套批注/附件存储。

### B.4 客户列表/详情页（P2，只读）

- **客户/别名只读（owner 裁决）**：桌面 P2 不提供新建/编辑客户、不编辑/删除别名、不做合并/疑似重复确认 UI；客户由平台按公告采购人归并/新建生成，疑似重复由平台管理员在管理台确认处理。
- 列表（`GET /v1/accounts`）：显示名、统一社会信用代码（平台返回才显示，缺失不显示 `未知`）、别名数、关联机会数（平台字段或详情内页）、`疑似重复 · 待管理员确认` 只读标签（仅平台返回疑似重复标记时；无操作按钮，tooltip `由管理员在平台确认后再合并`）；`accountMatch`/`creditCodeMissing` 若平台在列表返回则按 §B.3 映射展示；排序 `updated_at DESC, id DESC`；搜索走平台查询 `q`；服务端分页加载更多，不编造总数。
- 详情（`GET /v1/accounts/:id`）：
  - 头部：客户显示名；`疑似重复 · 待管理员确认` 只读标签；信用代码缺失标记；`accountMatch` 提示（`exact_name` 固定显示 `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`；`created` 类似提示；`exact_credit` 显示已按信用代码匹配）。
  - 基本信息：规范化全称、统一社会信用代码、可逆别名只读列表、关联机会列表（点击进机会详情）、关联联系人（该客户下可读写，复用联系人组件/接口 `GET/POST /v1/accounts/:id/contacts`、`PATCH /v1/contacts/:id`）。
  - 原始采购人说明：`公告中的原始采购人名称保留在公告层，不因客户归并而改写。`
  - **时间线**：P2 平台只有机会时间线，客户详情不单独拉客户级时间线、不做本地伪聚合；点击关联机会进入对应机会详情时间线；P3 再做全局/客户时间线页。
- 空态：成功且无关联机会 `这个客户还没有关联机会`（仅成功空态）；列表成功空 `还没有客户` + `客户由平台按公告采购人归并生成；疑似重复由管理员确认。`；加载失败/离线分开文案，不显示空态。

### B.5 与标书写作 / 合同审核 / 知识的衔接

- **标书写作（P2）**：机会详情与公告详情都不复制标书写作能力；通过 P1 `bidImportTender` 导入并在本机 `project.json.source` 记录公告 `targetTenderId` 与 additive `opportunityId`（P2 范围已含）。打开已有标书项目仍走零雷达网络；机会转派/客户归并不改已有标书项目的账号归属；机会详情只显示本地项目名/状态与 `打开` 入口，不做项目文件跨账号共享或平台托管。未导入时给 `导入到标书写作` 入口；多公告机会先选公告。
- **合同审核（P3）**：机会/投标成熟后提供显式入口（如从机会详情进入合同审核智能体并带上机会/公告/客户上下文）；P2 只保留现有标书写作与合同审核助手在壳层的既有入口，不做自动跳转/自动建会话/自动归档文件。合同状态与审核结果是否回写机会由 P3 平台契约定义，桌面不提前造字段。
- **知识（P3）**：收藏/素材进知识、公告/投标产物入知识库均归后续新实体；P2 不在机会页面提供「一键入知识」按钮，也不把资讯收藏伪装成知识素材。

---

## C. 交互与口径

### C.1 阶段迁移、`paused` 与旧字段过渡

**阶段枚举（冻结 6 值，平台校验迁移；桌面只显示 stage 一套真相）**：

| 阶段值 | 桌面标签 | 语义 | `paused` | 对应旧兼容字段 `status`/`followUpStatus` 镜像（draft4 B4） |
|---|---|---|---|---|
| `lead` | 线索 | 尚未跟进 | 恒 false | `new` |
| `following` | 跟进（`paused=true` 时显示 `已暂停` 标记） | 跟进中 | 可 false/true（true 仅允许 following） | `following`（`paused=true` 时镜像 `paused`） |
| `bidding` | 投标中 | 准备投标 | 恒 false | `following` |
| `submitted` | 已投标 | 已递交投标 | 恒 false | `following` |
| `won` | 已中标 | 中标结果 | 恒 false | `won` |
| `lost` | 未中标 | **仅指未中标** | 恒 false | `lost` |

- 归档是独立字段 `archiveState='archived'`（`archivedAt/archiveReason`），不是阶段；归档原因：`manual_abandoned`（主动放弃）/ `admin`（管理员归档）/ `deadline_passed`（sweep）；桌面展示映射并在 P1 旧服务端兼容 `manual` → `管理员归档`。「主动放弃」不写 `lost`。
- `paused` 规则（draft4 B4）：`paused=true` 只允许 `stage=following`；写 `stage≠following` 且 `paused=true` 返回 **422 `PAUSED_REQUIRES_FOLLOWING`**；迁移离开 following 平台自动 `paused=false`；`paused` 不是阶段、不进入 6 值筛选/下拉/阶段枚举；桌面只按服务端 `allowedNextStages` 渲染阶段目标（若暂停/恢复作为可写目标由平台下发才展示，桌面不自算）。
- 旧状态反向映射（服务端从 stage/paused 单向镜像；桌面过渡期用于缺 `stage` 的响应显示）：`new→lead`、`following→following`、`paused→following+paused=true`、`won→won`、`lost→lost`。
- **桌面显示规则（按 `crm` 能力位与字段推导，不靠布尔记忆）**：
  1. **P2 且响应含 `stage`**：只显示 `stage` 中文标签与阶段控件/筛选；`paused` 仅作为 `following` 上的 `已暂停` 标记显示，不出现 paused 筛选项/阶段项；完全忽略旧 `status/followUpStatus` 用于展示/控件（只作兼容字段读取/防御）。
  2. **P2 服务端但个别机会缺 `stage`（异常/过渡响应）**：按反向映射表推导显示阶段（单一阶段标签）；旧 `paused` 映射为 `following` 并标 `已暂停` / tooltip `旧状态字段：已暂停，按阶段规则显示为跟进`（不并列第二个状态控件）；写操作仍只发 P2 阶段接口，不回写旧字段；拿到含 `stage` 的响应后自然覆盖。
  3. **P1 旧服务端 / `crm !== true`**：继续使用 P1 旧状态控件（含 `paused`），在区域说明标 `旧平台状态`，不把旧状态控件伪装成 P2 阶段；P2 导航/接口不出现；待平台升级 `crm===true` 后切阶段 UI。
- 筛选与统计：P2 `机会` 工作台阶段筛选 `全部/线索/跟进/投标中/已投标/已中标/未中标`；归档单独分段；不提供 `已暂停` 筛选（`following+paused=true` 只带标记出现在列表/详情）。旧 `公告` 列表的 P1 状态筛在 legacy 模式保留。
- 按钮可用态：**只照 `allowedNextStages`**；管理员额外回退目标只照 `adminRollbackStages`（普通用户恒 `[]`）；不硬编码迁移表、不自算谁能回退；`PUT /stage` 409 `STAGE_TRANSITION_INVALID` 只属于新端点，旧 `/status` 写 won/lost 豁免（active 任意 stage→won/lost 200、审计 legacy）且旧 `/status` 写保持 P1 既有状态事件、不另发 `stage_changed`。
- 文案/测试影响提示：P1 现有 `model.ts` 的 `STATUS_FILTER_LABELS`/`FilterStatus` 含 `paused`，P2 实现需新增 `Stage` 映射/标签与 `paused` 标记，旧常量仅 legacy 使用（本稿不改代码）。

### C.2 写入口与只读态（沿用 P1，不另起一套）

| 写动作 | 入口/页面 | P2 写接口（draft4 定稿） | 并发/幂等（沿用 P1 机制） | 归档态（archived） |
|---|---|---|---|---|
| 更改阶段 | 机会详情阶段卡 → `ConfirmModal` | `PUT /v1/opportunities/:id/stage`，body `{stage, paused?, note?}`；必带 `If-Match` + `Idempotency-Key`；按钮目标只来自 `allowedNextStages`（管理员回退来自 `adminRollbackStages`） | 打开模态捕获 `expectedRevision`；`WriteGate` 只包请求函数；同拍 N 次=1 次；成功后按统一回包一次回填，不做二次 GET；409/422 不自动重放 | **禁**（除 `won/lost` 结果回填且 `allowedNextStages` 允许）；本地先拦截/请求数 0，服务端兜底 409 `TENDER_ARCHIVED` 按 P1 归档卡 |
| 回填结果（won/lost + note） | 机会详情阶段/结果区；选择 `won`/`lost` 触发确认 | `PUT /v1/opportunities/:id/stage` body `{stage:'won'|'lost', note?}`（须在 `allowedNextStages` 内；归档例外允许任意 stage 直接回填 won/lost）；旧服务端 legacy 才用 P1 `PUT /v1/tenders/:id/status`（旧接口 won/lost 豁免新状态机、审计 legacy） | 同上；`note` trim 后 Unicode 码点 ≤4000 本地校验；新端点按状态机校验，非法返回 `STAGE_TRANSITION_INVALID`；旧 `/status` 保持 P1 `exactKeys(['status','note'])` | **允许**（仅 owner 或管理员 `CanClaimAny` 服务端裁决；未认领归档确认前提示复用 P1；403 专属文案复用 P1，请求数 1 不重试） |
| 放弃并归档 | 机会详情阶段卡/更多菜单 → `ConfirmModal` | `POST /v1/opportunities/:id/archive`，桌面放弃动作 body `{reason:'manual_abandoned'}`（归档原因枚举：放弃 `manual_abandoned`、管理员归档 `admin`、sweep `deadline_passed`）；If-Match + Idempotency-Key；owner 或 admin | 同上；失败保留确认框/错误卡（同尝试同 key 手动重试）；不自动重试 | 已归档不显示此动作；平台另有 `POST /v1/opportunities/:id/unarchive`（body `{reason?}`）但 P2 桌面不做恢复入口（归 P3/管理台） |
| 认领/取消认领 | 机会详情头部/公告详情（P1 现有） | 沿用 P1 `/v1/tenders/:id/claim` facade（映射机会）；旧接口不强制 If-Match，仍走 P1 规则 | 沿用 P1 §5.1/5.2/5.4 | **禁**（复用 P1 disabled 文案 `已归档 · 不能认领`/`已归档 · 不能取消认领`） |
| 联系人新增/编辑 | 机会详情（`accountId` 非空时）/客户详情联系人区；未关联客户不显示入口 | `GET/POST /v1/accounts/:id/contacts`、`PATCH /v1/contacts/:id`（其余联系人 CRUD 按平台契约/权限）；**不存在 `/v1/opportunities/:id/contacts`**；必带 If-Match + Idempotency-Key | 捕获实体 revision、单飞 gate、`If-Match`/幂等键、409/428 卡；写回包 `{id, revision, name, ...实体字段, updatedAt}` 一次回填；服务端 403 动作级卡 | 归档机会默认仅展示联系人只读；是否可写按平台返回/服务端裁决，桌面不按角色自算 |
| 批注/反馈/导出 | 关联公告详情（P1 页签） | 沿用 P1 | 沿用 P1 §5/§6 | 允许（复用 P1 归档矩阵） |

**写回包统一字段（draft4 B5，桌面一次回填、不二次 GET）**：

- 新机会写接口成功回包：`{id, revision, archiveState, stage, paused, status, allowedNextStages, adminRollbackStages, opportunityId, tenderId?, ownerId?, ownerName?, accountId?, accountMatch?, creditCodeMissing?}`。桌面一次消费：更新机会列表/详情与 `allowedNextStages`/`adminRollbackStages`，同步当前公告 P1 缓存行的 additive 字段/revision，并按 P1 规则清 `detail_revision=NULL`（非完整详情）；`tenderId` 有则定位 primary，其余关联公告由平台同 revision 镜像（见 §D.2 #5）；回包未带 `archiveReason`/`archivedAt` 时保持本地已知或按详情刷新获取，不编造原因。
- 客户/联系人写回包：`{id, revision, name, ...实体字段, updatedAt}`（P2 桌面不写客户；联系人写走此形状回填）。
- 错误 `current`（draft4 B6）：`REVISION_CONFLICT`(409)、`STAGE_TRANSITION_INVALID`(409)、`TENDER_ARCHIVED`(409 沿用 P1 码) 都带 `current{id, revision, archiveState, stage, paused, status}`；`STAGE_TRANSITION_INVALID` 另带 `allowedNextStages[]`；`PAUSED_REQUIRES_FOLLOWING`(422)。

**只读态与一致性规则**：

- 所有机会/客户/联系人写按钮在离线、归档禁止项、只读状态下：视觉 disabled + `title` 说明原因 + 请求路径 gate/前置检查拦截（请求数 0，遵守证据规则「不可用≠置灰」）。客户与别名 P2 只读，无任何写按钮/表单。
- 归档只读卡片、409 `REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED`/428 `PRECONDITION_REQUIRED`/409 `IDEMPOTENCY_CONFLICT`、403 权限卡**全部复用 P1 `shared/feedback` 的 `DecisionCard`/`ConfirmModal` 组件与文案结构**（不新建第二套错误卡）；新增 `STAGE_TRANSITION_INVALID`/`PAUSED_REQUIRES_FOLLOWING` 用同一 `DecisionCard` 组件与可读文案（见 C.3）；机会冲突摘要行沿用 P1 格式，仅把「状态」字段替换为「阶段」并补充客户名；若需逐字保持 P1 可沿用原文。
- 冲突合并：P2 `error.current` 形状为 `{id, revision, archiveState, stage, paused, status}`（不是 P1 的 13 键）；按同一原则用服务端事实字段合并本地机会/公告缓存、清详情完整性标记、保留草稿/输入、不自动重放；最多自动补全 1 次不带 If-None-Match 的详情，用户点 `刷新最新` 是新请求另计 1 次。`STAGE_TRANSITION_INVALID` 可显示服务端返回的 `allowedNextStages`（刷新最新详情/按钮）。
- 离线：P2 **不新增 CRM 本地 SQLite 缓存/离线读**；公告层已有 P1 团队缓存仍按 P1 只读显示并标离线；机会/客户/联系人页面没有本次会话数据时显示 `当前离线，暂时无法读取平台数据` + `重试`（不落盘假缓存/不显示空态）；所有写按钮禁用 + `当前离线，联网后才能提交`；不排队、不自动补发。
- 权限（draft4 B5）：读可见沿用雷达访问策略（admins/company/restricted 安全组），不新增逐客户私密设置；写：阶段/暂停/归档/跟进/批注 = 机会 owner 或管理员 `CanClaimAny`（**未认领机会仅管理员可改阶段**；桌面仍以服务端 `allowedNextStages`/403 为准，不自算）；账户/联系人 CRUD = 有雷达写权限用户可建可编，归并/删除/改信用代码仅管理员（管理台）；全部写审计；归档后只读允许结果回填/追加批注/导出/读，其余写拒绝。读 403 走 P1 §3.5 统一分支；写 403 动作级常驻卡不清缓存、不改 token、不重试；403 文案复用 P1 动作语义（联系人等新动作措辞按服务端返回或中性 `当前账号没有操作团队商机的权限，请联系管理员或切换账号。`）。
- 角色（`/v1/me.roles` 的 `sales`/`admin`）：仅用于说明文案/入口提示（如 admin 提示去平台管理台确认客户重复/回退审计提示），**不作为前端授权判据**；桌面不调用 `/api/v1/radar/admin/*`（沿用 P1 口径）；管理员合并不进桌面 UI。

### C.3 错误/空态/反馈渠道（浅色可读、常驻手动关闭、无原生弹窗、唯一渠道 `shared/feedback`）

- 渠道规则完全沿用 P1 §9.2 与 `DESIGN.md` 四渠道：
  - 进行中 → `StatusSlot` 固定槽位（高度恒定，不顶布局）；
  - 瞬时成功 → `NoticeToast`（3–6s 自动消失，可带一个动作）；
  - 决策/确认/冲突/归档/错误/空态失败 → `DecisionCard`/`ConfirmModal`（常驻到用户点明确按钮，不自动消失）；
  - 明细/诊断 → `PayloadDialog`（摘要+详情，不铺裸 JSON）。
- 浅色/深色可读性：只用 `--fb-*`/`--bw-*` 语义令牌，不硬编码浅色值；实现验收两主题截图/对比度检查（错误文本与底色对比度达标）；同一句提示不跨两个渠道出现。
- 无系统原生弹窗：不调用 `alert/confirm/showMessageBox`；所有确认走 APP 内 `ConfirmModal`（`radar-forms.tsx:88`），Esc/点遮罩/× 可关、焦点返回触发按钮。
- 错误常驻并手动关闭：所有失败/冲突/权限/归档拒绝卡都带 `关闭`/`取消`/主动作；写失败保留输入与草稿，不顶掉正文/缓存/已加载列表。
- 空态遵循证据规则三态：**缺失**（旧服务端/字段未提供）不写「没有」结论；**空**（平台成功返回空）才显示空态；**未加载/加载中/离线/失败**不显示空态结论；客户/机会/联系人/时间线分别区分「未加载 / 成功空 / 读取失败」。
- CRM 文案建议（新文案仍走同一 `shared/feedback` 组件，不新造渠道）：

| 场景 | 标题/正文（常驻卡或空态） | 动作 |
|---|---|---|
| 客户加载失败 | `客户读取失败：{describeFailure 原因}`；保留已加载内容 | `重试` / `关闭` |
| 客户列表空态 | `还没有客户`；小字 `客户由平台按公告采购人归并生成；疑似重复由管理员确认。` | `刷新` |
| 客户详情无关联机会 | `这个客户还没有关联机会`（仅成功空态） | 无 |
| 客户匹配提示 | `exact_name`：固定 `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`；`created`：`客户由平台按名称新建，待管理员核实/可归并`；`creditCodeMissing=true`：`统一社会信用代码缺失` 标记 | 无（只读） |
| 疑似重复标签 | 只读标签 `疑似重复 · 待管理员确认`，title `由管理员在平台确认后再合并` | 无动作 |
| 我的跟进空态 | `还没有在跟的商机。在「招标公告」里认领一条，它会出现在这里。` | `去招标公告` / `刷新` |
| 未关联客户的联系人区 | 固定 `该机会尚未关联客户，暂不能添加联系人`；不显示添加入口 | 无 |
| 机会详情加载失败 | `跟进读取失败：{原因}`；保留已显示内容 | `重试` / `关闭` |
| 阶段冲突 409 `REVISION_CONFLICT` | 复用 P1 冲突卡结构：标题 `这条商机已被其他人更新`；摘要 `最新版本 r{rev} · 阶段 {阶段中文} · 客户 {客户名或未关联客户} · 认领：{P1 fallback} · 更新于 {MM-DD HH:mm}`；正文 `你的操作没有提交，输入和草稿已保留。` | `刷新最新` / `取消` |
| 非法阶段迁移 409 `STAGE_TRANSITION_INVALID` | 同一 `DecisionCard`：`这次阶段变更没有提交`；正文 `服务端不允许当前阶段到目标阶段；可用的下一步已按最新状态刷新。`；可展示服务端 `allowedNextStages`；保留当前阶段/选择 | `刷新最新` / `关闭` |
| 暂停规则 422 `PAUSED_REQUIRES_FOLLOWING` | 同一 `DecisionCard`：`已暂停仅适用于跟进阶段`；正文 `这次阶段变更没有提交；请选择合法目标后重试。`；保留当前阶段/选择 | `关闭` |
| 归档写拒绝 | 复用 P1 归档卡：标题 `这条商机已归档`；正文 `归档后仅支持结果回填、追加批注、提交反馈与导出；{动作中文}没有提交。` | `知道了` / `返回列表` |
| 联系人保存失败/409 | `联系人保存失败：{原因}` / 复用 P1 冲突卡结构；保留表单 | `重试` / `关闭` |
| 离线 | 固定 `离线 · 当前显示本次会话已加载内容`；CRM 页离线不可用 `当前离线，暂时无法读取平台数据`；写禁用 title `当前离线，联网后才能提交` | `重试` |

### C.4 导入/项目归属衔接（targetTenderId / opportunityId）

- **`targetTenderId` 语义不变**：`project.json.source.targetTenderId` 唯一判重键、`source.accountId` 账号归属、`source.snapshot` 精确形状、旧 local 项目认领、打开已有项目零网络全部按 P1 §8 执行；机会转派/客户归并不改已有标书项目的账号归属。
- **`opportunityId` additive（P2 范围）**：`ProjectSource` additive `opportunityId?: string`；`normalizeSource`/sourceTag round-trip 保留；旧项目无该字段按缺失处理、不重写、不编造；判重仍只看 `targetTenderId`；打开项目仍零 radar 网络；`source.snapshot` 不变、不存阶段/归档动态状态。
- **从机会详情导入标书**：多公告机会必须让用户选具体公告（或平台返回的 `primaryTenderId` 唯一时直接用它并显示公告标题供确认），`targetTenderId` 用真实公告 id，不合成 opportunity id；导入后写入 `opportunityId`（平台已提供）与现有 `snapshot`（来自 `GET /v1/tenders/:id` 公告核实响应，P1 流程不变）；本地判重仍按 `targetTenderId`，若账号已有同 `targetTenderId` 项目走 P1 冲突/打开已有逻辑，不自动新建/覆盖。
- **标书写作侧**：机会详情 `标书项目` 区块仅展示/打开本地项目与发起 P1 导入；项目列表、账号归属过滤、未归属认领入口不改语义；项目标题/采购人/截止仍显示项目自身字段，CRM 客户归并不改已有项目文件。
- **本机手动商机**：仍是本机私有层（本地桶 `manual`），不属于平台 Account/Opportunity；分享到团队仍走 P1 `share`/`POST /v1/opportunities`（P2 平台保证该端点 facade 兼容，见 §D.2 #8）；手动商机的 buyer 字符串不自动创建平台客户。

### C.5 明确不做（汇总清单，详见 §E.1）

- 资讯：不做归档/sweep、不落盘资讯、不做本地同步 token/delta、已读不上平台、不做收藏/素材/知识、不做新闻源管理/内嵌 webview/全文搜索/自定义时间范围/新消息通知、不做本机时区二次过滤/日期分组、不自己算窗口、不自定义/截断 limit。
- CRM：P2 不做报价/平台投标文件/投标记录/全局时间线页/台账页/完整漏斗页/合同审核知识衔接/多公告合并拆分 UI，不做这些区块的占位；不做本地 CRM 真源/合并/本地 SQLite 缓存/离线读/离线写队列；不做前端可见性/过期/权限/状态机/阶段按钮迁移/漏斗总数自算；不做暗私客户、客户/别名写/合并/疑似重复确认 UI；不做本地联系人自动上传合并；不做假台账/假漏斗/假空态/假成功。
- 通用：不新增第五种反馈渠道，不调用系统原生弹窗，不私改 P1 归档只读/冲突/权限文案结构，不在前端伪造平台字段。

---

## D. 拆表对桌面侧的影响与假设

### D.1 字段来源矩阵（按 draft4 对齐；P3 实体不在 P2 矩阵）

| 数据/字段 | 来源接口（draft4） | 桌面用途/约束 |
|---|---|---|
| 公告事实：`id/title/kind/buyer(purchaser)/region/category/budget/deadline/summary/attachments/contentVersion/version/revision` | `GET /v1/tenders/:id`、`GET /v1/tenders`、`delta`（P1 现有）；公告层值不可变/版本化 | 公告详情/列表/导入标书/附件缓存沿用 P1；原始 buyer 永不改写；公告层字段进 P1 缓存 |
| 公告 facade 增补：`opportunityId/stage/paused` | `GET /v1/tenders`、`GET /v1/tenders/:id`、delta 增补（列表轻量同场增补，不串详情大字段）；P1 既有字段 `revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason/followUpStatus/claimedBy/updatedAt` 不消失 | P1 缓存/写回/冲突处理继续工作；新增字段 additive，缺失不报错、不显示 0/空假值；`archiveState` 是 opportunity 镜像（单一真源）；`followUpStatus` 只兼容映射 |
| 机会列表/详情：`opportunityId/stage/paused/archiveState/archivedAt/archiveReason/owner/ownerName?/accountId(可空)/account{...}/contacts?/tenders[]摘要/allowedNextStages[]/adminRollbackStages[]/revision/updatedAt` | `GET /v1/opportunities?scope=active|archived|all&stage=&from=&to=&limit=&cursor=`（排序 `updated_at DESC, id DESC`，cursor 编码 `(updated_at,id)`）；`GET /v1/opportunities/:id`（不内嵌 timeline[]） | 机会工作台/详情展示；不从前端把多条 tender 自合并成机会；不编造不存在的截止/负责人/计数；`revision` 与 primary tender 共用同一值用于 If-Match/冲突；缺失字段不显示假值 |
| 机会写回包（新接口） | `{id, revision, archiveState, stage, paused, status, allowedNextStages, adminRollbackStages, opportunityId, tenderId?, ownerId?, ownerName?, accountId?, accountMatch?, creditCodeMissing?}` | 一次写回填（不二次 GET）：消费阶段/暂停/归档/允许目标/revision/归属；缺失字段不崩；按 `opportunityId`/`tenderId` 更新机会与已知公告缓存，其余关联公告由平台同 revision 镜像（见 D.2 #5） |
| 客户 Account（P2 只读） | `GET /v1/accounts`（排序 `updated_at DESC, id DESC`）、`GET /v1/accounts/:id`；字段 `id/name/normalized_name?/credit_code?/aliases[]/pendingDuplicate?/accountMatch?/creditCodeMissing?/revision/updated_at`；P2 桌面不调用 `POST /v1/accounts`、`PATCH /v1/accounts/:id` 或别名写 | 列表/详情只读展示；`exact_name` 固定提示 `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`；`creditCodeMissing` 显式标记；疑似重复只读；原始 buyer 只来自公告层；桌面不做匹配/模糊/合并 |
| 联系人（挂 account，P2 可读写） | `GET/POST /v1/accounts/:id/contacts`、`PATCH /v1/contacts/:id` 等（draft4 写回包 `{id, revision, name, ...实体字段, updatedAt}`）；排序 `created_at ASC, id ASC`；**无 `/v1/opportunities/:id/contacts`** | 展示与读写（仅在 `accountId` 非空时）；字段 `name` 必填，`title/phone/email/wechat/is_primary/note` 可空；按平台权限/脱敏原样展示，不在日志/错误文案打印联系方式值；`accountId=null` 固定 `该机会尚未关联客户，暂不能添加联系人` 且无添加入口；不动本机密封联系人 |
| 活动时间线（机会级，独立端点） | `GET /v1/opportunities/:id/timeline`：顶层数组、P2 不分页；事件 `{id, kind, occurredAt, title, detail?, actor?, payload?}`；排序 `occurredAt DESC, id DESC`；关联 tender 事件 ∪ 机会级事件；`/v1/tenders/:id/timeline` 保留并含同事件 id 的机会级事件 | 服务端排序、未知 kind 兜底、事件 id 原样；`stage_changed`/`opportunity_archived`/`opportunity_unarchived`/`account_linked` 按 payload 渲染；归档 200 可读；不存在/不可见 404 不冒充网络错误；不本地重排/不双发事件 |
| 阶段漏斗计数（P2 摘要若平台提供） | 平台返回的机会列表 counts 或统计字段（当前 draft4 未冻结独立 counts 接口） | **仅平台提供计数时**显示并标 `平台统计`；不提供则隐藏，不显示占位/不前端用已加载页自算总数 |
| 本地已读：`newsRead` | 本机账号桶（本稿定稿，不走平台） | 见 §A.5；与 CRM 无耦合 |
| P3 实体（报价、平台投标文件、投标记录等） | 不在本稿 P2 字段矩阵；P3 由平台另立契约 | P2 桌面不做这些区块、不占位、不缓存 |

### D.2 Facade 与跨层口径（已由 draft4 / owner 定，不再列待确认）

- **直接拆表立场**：桌面支持平台直接拆表（公告层 + 机会层），不要求先在 `radar_tender` 加 `stage` 再二次拆；桌面只依赖契约/facade 不变式，不依赖旧表结构。P2 契约已一次性明确机会/客户/联系人/能力位；`crm===false` 时桌面不显示 P2 导航/不调用 P2 接口。

1. **facade 永远可用**：`/v1/tenders/:id` 及 P1 所有子路径（timeline/document/attachments/annotations/claim/status/analyses/feedback/export/uploads/opportunities）继续按 P1 契约工作（映射主机会或其公告）；`project.json.source.targetTenderId` 与 `snapshot` 语义/判重不变；`opportunityId`/`stage`/`paused` 仅 additive。旧客户端 0.1.7 与 P1 桌面不因拆表改变请求/响应形状；旧客户端只看镜像 `status` 展示。
2. **阶段/paused/旧 status 单向镜像**：平台以 opportunity 的 `stage/paused/archiveState` 为单一真源，服务端单向同步旧 `status`/`followUpStatus` 组合表（lead/new、following/following、following+paused/paused、bidding|submitted/following、won/won、lost/lost）；桌面 P2 只写新接口 `PUT /v1/opportunities/:id/stage` / `POST /archive|unarchive`，不双写旧 `status`；旧 `PUT /v1/tenders/:id/status` 写 won/lost 豁免新状态机（active 任意 stage→won/lost 200，审计 `legacy=true`），`STAGE_TRANSITION_INVALID` 只属于新端点；旧 `/status` 写保持 P1 既有状态事件、不另发 `stage_changed`；`paused` 只允许 following（否则 422），离开 following 自动清零。
3. **机会/账户接口与排序**：桌面**不在前端把公告按 `opportunityId` 分组合并**；机会页全部读 `/v1/opportunities` 接口，公告事实仍读 `/v1/tenders` facade。机会列表排序 `updated_at DESC, id DESC`（cursor `(updated_at,id)`；任何机会写包括阶段/批注/跟进/认领/释放/结果/归档都推进 `updated_at`）；列表列显示更新时间与排序一致；翻页重复由桌面按 `opportunityId` 去重，漏行下次刷新修正。`GET /v1/accounts` 排序 `updated_at DESC, id DESC`；联系人 `created_at ASC, id ASC`。机会详情不内嵌 `timeline[]`，时间线只读独立端点 `/v1/opportunities/:id/timeline`（顶层数组、P2 不分页）。
4. **写并发/校验顺序**：所有新写接口必带 `If-Match` + `Idempotency-Key`；校验顺序按 draft4 B6：`401/403/404` → 幂等重放（同键直接返回首次结果）→ `428`/格式 400 → `TENDER_DELETED/TENDER_ARCHIVED` → `REVISION_CONFLICT(409)` → `STAGE_TRANSITION_INVALID(409)` → `PAUSED_REQUIRES_FOLLOWING(422)` → 其他业务。`current{id, revision, archiveState, stage, paused, status}`；`STAGE_TRANSITION_INVALID` 另带 `allowedNextStages[]`；写接口校验目标 ∈ `allowedNextStages ∪ adminRollbackStages`，传 `allowedNextStages` 外且不在 `adminRollbackStages` 的目标回 `STAGE_TRANSITION_INVALID`；桌面不自算谁能回退（`adminRollbackStages` 普通用户恒 `[]`）。
5. **多公告机会同 revision 镜像（draft4 定稿，不再是假设）**：每次机会写只取一个 sequence 号，同一数值写到 opportunity 行与所有关联 tender 行（`radar_opportunity_tender` 全部），并把 `stage/paused/archiveState/updatedAt` 镜像到每条关联 tender；`opportunity.revision ≡ primary tender.revision`，delta 与桌面 P1 缓存对每条公告都拉得到同一最新态。桌面不为 P2 重做同步：P1 delta 桶/游标不变，列表/delta 行 additive 字段直接进缓存；机会写响应一次回填（新接口全量字段），缺失详情按 P1 `detail_revision=NULL` 规则处理，由 delta/下次刷新补全。
6. **错误信封复用**：P2 `/v1` 继续使用 `{error:{code,message,current?}}` 与 P1 错误码（`REVISION_CONFLICT/TENDER_ARCHIVED/TENDER_DELETED/PRECONDITION_REQUIRED/IDEMPOTENCY_CONFLICT/FORBIDDEN/...`）+ 新码 `STAGE_TRANSITION_INVALID`(409, 带 `allowedNextStages`)、`PAUSED_REQUIRES_FOLLOWING`(422)；资讯 400 `VALIDATION_ERROR`/404 `NOT_FOUND` 沿用 P1；`requestId` 按 P1 现有诊断/响应头透传；桌面 `api-client.ts` 的 `NEW_RADAR_CODES`/`errorCode`/`CODE_COPY` 需扩展且不丢失 `current`/`allowedNextStages`。
7. **读 403 分支范围**：draft4 确认资讯与 CRM 沿用雷达访问权限（`/v1` 两道闸），P1 §3.5 的读 403 统一分支继续适用于 `/v1/news`、`/v1/opportunities`、`/v1/accounts`（清 tender 缓存/附件索引、置 forbidden、不清登录令牌）；若未来平台细分权限再单独调整豁免，本轮无需待确认。
8. **拆表与旧 `POST /v1/opportunities`（P1 手动商机共享）**：P1 该端点语义是「共享本机手动商机为团队 tender」；P2 平台拆表后该端点路径保留并映射新表，桌面调用方式/白名单不变，避免 P1 手动商机分享回归。
9. **`source.snapshot` / 本地缓存 / 离线**：`snapshot` 仍来自 `GET /v1/tenders/:id` 公告层；不存机会阶段/归档；P1 缓存表 `radar_tender` 继续只存公告行，`payload_json` 天然保留 additive `opportunityId/stage/paused` 字段（机会写回包/revision 同步可更新）；**P2 不新增 CRM 本地 SQLite 缓存/离线读**（owner 裁决）；公告层沿用 P1 缓存离线只读，机会/客户/联系人在线取，离线不可用+重试；`ProjectSource.opportunityId` additive（P2 范围），旧项目不重写、`targetTenderId` 判重不变。
10. **旧服务端降级**：`/v1/me.capabilities` 缺失或 `newsPaging/crm !== true` 时按 legacy 处理：`crm:false` 整块 P2 CRM 导航/接口不出现、保留 P1 公告/旧状态 UI；`newsPaging:false` 只走无参 `listNews()` 旧分支（近 7 天 20 条），不调参数分支/`/v1/news/:id`/不发 `kind`；顶层数组防御仅作解析健壮性，不作能力判定依据。

### D.3 桌面需要改哪些文件（清单，不写实现；本 PR 不改任何代码）

**连接器/契约层**
- `packages/connectors/src/tender-radar/types.ts`：`NewsListQuery.kind?`（P2 additive）；`RadarCapabilities` 增 additive `newsPaging`/`crm`（缺省 false/legacy）；机会/Stage/Paused/Account/Contact/事件类型（事件形状沿用 P1 `{id,kind,occurredAt,title,detail?,actor?,payload?}`）；错误码 `STAGE_TRANSITION_INVALID`/`PAUSED_REQUIRES_FOLLOWING` 与 `current`/`allowedNextStages`。ProjectSource 扩展只在 `apps/desktop/shared/bid-project/project-store.ts`。
- `packages/connectors/src/tender-radar/client.ts`：`listNewsPage` 补 `kind`（门控由 renderer/能力位负责）；`/v1/news/:id` 沿用；机会 `GET /v1/opportunities`（scope/stage/from/to/limit/cursor）、`GET /v1/opportunities/:id`、`GET /v1/opportunities/:id/timeline`、`PUT /v1/opportunities/:id/stage`、`POST /v1/opportunities/:id/archive|unarchive`；客户 `GET /v1/accounts`、`GET /v1/accounts/:id`；联系人 `GET/POST /v1/accounts/:id/contacts`、`PATCH /v1/contacts/:id` 等；保留 `listNews`（无参）/`getNews` 分支；错误映射新码。
- `packages/connectors/src/tender-radar/normalize.ts`：`normalizeNewsPage` 保留顶层数组防御（解析健壮性，不折成空页）与 kind 字段；机会/Account/Contact normalize（`accountId` 可空、`accountMatch`/`creditCodeMissing`/`credit_code_missing`、`allowedNextStages`/`adminRollbackStages`、`paused`）；时间线新事件 kind 与 payload 保留、未知 kind 降级；错误 `current`/`allowedNextStages` 解析。
- `packages/connectors/src/tender-radar/mock.ts`：P2 fixtures（`newsPaging`/`crm` true/false、news 30 天默认/kind/400 VALIDATION_ERROR/404 NOT_FOUND、阶段 6 值+paused/422/409 STAGE_TRANSITION_INVALID、adminRollbackStages、manual_abandoned/admin/deadline_passed、accountMatch/creditCodeMissing/accountId null、联系人挂 account、时间线四类新事件、legacy 数组新闻）。

**Electron 主进程**
- `apps/desktop/electron/main/tender-radar-personal-store.ts`：`AccountStoreData` additive `newsRead: Record<newsId,RFC3339>`、`parseAccountStore`/`emptyAccountStore`/所有 mutate 保留 `newsRead`、校验/上限 2000 裁剪；旧桶 `shared/privacy` 规则不变。
- `apps/desktop/electron/main/tender-radar-local-actions.ts`：新增 `radar.news.read.get/mark/unmark`（账号解析、`IDENTITY_UNCONFIRMED` 拒绝、原子写）、`personal.load` 返回保留 `newsRead`。
- `apps/desktop/electron/main/radar-capability-probe.ts`：解析并持久化 additive `newsPaging`/`crm` 布尔（缺省 false/legacy；保持 P1 四布尔旧行为，旧服务端无字段仍 legacy）。
- `apps/desktop/electron/main/external-service-registration.ts`：`exactKeys`/action 映射扩展（news 参数 GET 透传；`PUT /v1/opportunities/:id/stage`、`POST /v1/opportunities/:id/archive|unarchive`、联系人 `POST /v1/accounts/:id/contacts`、`PATCH /v1/contacts/:id` 等写白名单与必填 `If-Match`/`Idempotency-Key` 校验；工具 `news.list` 无参保持；旧 `/status` 行为不变）；新写接口复用 P1 header 注入/冲突 helper。
- `apps/desktop/electron/main/external-service.ts`：`/v1/opportunities`/`/v1/accounts`/`/v1/news` 路径错误信封透传/`current` 保留；读 403 分支沿用 P1；资讯 ETag 可选边界；`/v1/tenders/:id/timeline` 与机会时间线不做 304；不新增原生弹窗。
- `apps/desktop/electron/main/radar-lifecycle-db.ts` / `radar-lifecycle-service.ts`：默认不改表结构（P1 缓存 `payload_json` 透传 additive `opportunityId/stage/paused`），仅在需要按机会状态回填公告缓存时复用现有写回填/广播。
- `apps/desktop/shared/bid-project/project-store.ts`、`apps/desktop/electron/main/chat-session-titles.ts`、`apps/desktop/electron/main/tender-handoff.ts`、`apps/desktop/electron/main/ipc.ts`、`apps/desktop/electron/main/bid-import.ts`：按 P1 §8 扩展 additive `source.opportunityId` round-trip/判重不变；导入入口支持从机会详情选择公告；`targetTenderId`/`snapshot`/旧 local 认领/打开零网络/账号归属不变。
- `apps/desktop/electron/main/external-service-registration.ts` 工具通路：`news.list` 无参兼容；如 P2 给模型加机会读工具，按 P1 工具写 If-Match/幂等/冲突 helper（不新增写能力）；工具权限不擅自放宽。

**渲染层（tender-radar surface）**
- `apps/desktop/agents/tender-radar/surface/index.tsx`：资讯加载拆出 `loadSettings`（错误不串额度）、参数化默认省略 from/to + limit 固定 20 + cursor 分页、详情 `/v1/news/:id`、已读状态、切账号 epoch、能力位门控（`newsPaging`/`crm`）；P2 二级导航与页面切换（`crm:true` 才出现）；机会/客户读取与写流程。
- `apps/desktop/agents/tender-radar/surface/components/radar-ticker.tsx`：跑马灯保留；label 入口/未读 badge（仅已读状态可用且 `newsPaging===true` 时）、空/加载/离线态文案区分；不改动画机制（面板空态 `当前时间窗内没有动态` vs 旧分支 `暂无动态` 由动态面板渲染）。
- `apps/desktop/agents/tender-radar/surface/components/radar-list.tsx`：P1 公告列表保留；新增机会工作台列表（或拆新组件）：列阶段/客户/关联公告数/更新时间（与排序一致）、阶段 6 值筛选、归档分段、分页去重 `opportunityId`、平台计数漏斗摘要（仅有平台计数才显示）、`加载更多`、无 paused 筛选；公告行显示 `stage/paused` 徽标与跳转。
- `apps/desktop/agents/tender-radar/surface/components/radar-detail.tsx`：公告详情保留；时间线渲染兼容 `stage_changed`/`opportunity_archived`/`opportunity_unarchived`/`account_linked` 与 payload/回退徽标/未知 kind 兜底；不新增第二套批注/附件；归档文案与 P1 一致。
- `apps/desktop/agents/tender-radar/surface/components/radar-forms.tsx`：阶段更改（仅 `allowedNextStages` + 管理员 `adminRollbackStages` 回退）/结果回填/放弃归档（`manual_abandoned`）/联系人确认表单复用 `ConfirmModal` 骨架与 P1 校验（note trim/码点、隐私拦截仅本地联系人）；不新建原生弹窗。
- `apps/desktop/agents/tender-radar/surface/model.ts`：`Stage` 6 值/中文标签/筛选、`paused` 标记与旧 `status/followUpStatus→stage` 映射（paused→following+paused=true）、`accountMatch`/`creditCodeMissing` 展示映射、时间线新事件渲染辅助、机会/客户/漏斗展示模型、`writeConfirmCopy` 扩展与 P1 文案一致性；`STATUS_FILTER_LABELS` 仅 legacy 使用。
- `apps/desktop/agents/tender-radar/surface/api-client.ts`：新码/`current`/`allowedNextStages` 透传、新动作路由与错误文案（`STAGE_TRANSITION_INVALID`/`PAUSED_REQUIRES_FOLLOWING`/`TENDER_ARCHIVED`/`REVISION_CONFLICT`）、资讯 400 `VALIDATION_ERROR`/`404 NOT_FOUND` 与 `loadSettings` 错误分离。
- `apps/desktop/agents/tender-radar/surface/personal-store.ts`：`PersonalStoreData`/normalize 放行 `newsRead` 校验与账号隔离；本地联系人逻辑保留但不混 CRM。
- 新增组件建议（实现时定名）：`components/radar-news-panel.tsx`（动态面板+详情）、`components/radar-opportunities.tsx`（机会工作台/平台计数摘要）、`components/radar-opportunity-detail.tsx`（机会详情：阶段/结果回填/放弃归档/关联公告/联系人（accountId 判空）/本地标书项目/时间线）、`components/radar-accounts.tsx`（客户列表/详情只读 + 联系人读写）；样式并入 `radar.css`（只用现有/`feedback.css` 令牌，不硬编码浅色）。
- `apps/desktop/agents/tender-radar/surface/components/use-bid-import.ts` / `surface/bid-import.ts`：机会详情导入入口复用（多公告先选公告）；不改变 P1 主进程提交点/零网络打开/账号归属规则。
- `apps/desktop/agents/tender-radar/security/roles.yaml` / `agent/tools.yaml` / `capabilities.ts`：仅当 P2 要给模型新增/扩展工具参数（如 `news.list` 参数、机会读工具）时同步；P2 默认 UI 先行、工具权限按平台角色不擅自放宽。

**测试/文档（实现阶段，不在本 PR）**
- 契约/normalize 测试：`packages/connectors/test/tender-radar-p1-1b-p1-3-contract.test.ts`（新闻 30 天默认/kind/信封/错误码/legacy 数组防御；机会/账户/联系人/时间线/错误 `current`+`allowedNextStages`；fake `newsPaging`/`crm` false 门控）。
- 渲染层测试：`apps/desktop/test/tender-radar-p1-1b-p1-3-ui.test.tsx`、`radar-p1-2-read-path-archive.test.tsx` 等扩展（新闻空/错/离线/已读账号桶/新文案 `当前时间窗内没有动态`/旧分支 7 天、`crm:false` 不显示 P2 导航、阶段按钮按 `allowedNextStages`/管理员回退 `adminRollbackStages`、paused 422/标记、归档只读、`manual_abandoned` 映射、`accountMatch`/`creditCodeMissing` 提示、`accountId=null` 联系人提示、客户只读、无占位/无原生弹窗）。
- 主进程测试：`apps/desktop/test/` 下账号桶 `newsRead` 持久化/账号隔离/容器重写不丢（上限 2000 裁剪）、能力位 additive 解析、新写白名单 If-Match/Idempotency-Key、错误信封 `current`/`allowedNextStages`。
- 本稿只新增 `docs/design/radar-crm/desktop-draft.md`，不动上述任何文件。

---

## E. 明确不做清单 + 待拍板开放问题 + 与 P1 的同步点

> 待平台确认：无（draft4 已全部回复，旧版待平台确认条目已清理）；仅保留 §E.2 的 3 条待 owner 拍板。

### E.1 明确不做清单（合并去重）

**资讯**
1. 不做归档、归档状态/页签/只读态、deadline 自动归档/sweep 复用。
2. 不把资讯列表/详情落盘（不建 SQLite/文件缓存、不写 `radar-cache`）；不做本地同步 token/delta/增量游标/后台轮询/SSE；刷新=按窗口整页替换。
3. 已读不上平台、不跨账号/跨设备同步、不进 `shared`/`privacy`、不写旧本地桶；不只在内存保存已读。
4. 不做收藏/素材/进知识（以后的新实体）；不做摘要生成、AI 改写、新闻源管理/启停、内嵌 webview、全文搜索、自定义日期范围/排序切换、新消息通知或桌面推送、批量已读操作。
5. 不自己计算 30 天/7 天窗口（默认省略 from/to 走服务端兜底）；不做本机时区二次过滤/日期分组；不提供自定义 limit、不截断用户输入（固定 20，客户端单次自限 ≤ 50）；`newsPaging !== true` 前不发送 `kind`、不调用 `/v1/news/:id`、不改用 NEWS_* 错误码名；旧服务端不显示空壳过滤/加载更多/不显示假空页。

**CRM**
6. P2 不做报价、平台投标文件、投标记录、全局时间线页、台账页、完整漏斗页、合同审核/知识衔接、多公告合并/拆分 UI；这些区块与接口全归 P3，P2 不做占位/假空态/假成功。
7. 不做本地 CRM 真源/合并视图/本地 SQLite 缓存/离线读/离线写队列：客户/联系人/机会/阶段/结果不本地合并、不前端归并重复客户、不做暗私客户。
8. 不前端自算可见性/过期/权限/可执行动作/状态机/阶段按钮迁移（按钮只照 `allowedNextStages`，管理员回退只照 `adminRollbackStages`）；不前端用已加载局部页凑漏斗/平台总数（无平台计数则漏斗摘要隐藏）；不把 deadline 推算当归档/过期业务状态；`paused` 不作为阶段值/筛选项/下拉项。
9. 不提供客户/别名写、合并、疑似重复确认 UI（P2 客户/别名只读，管理台处理）；不提供从机会关联/新建客户入口；`accountId=null` 不暴露联系人添加入口。
10. 不自动上传/合并本机密封联系人；不把平台联系人联系方式写入日志/错误文案；不做平台联系人脱敏逻辑二次改写。
11. 不修改 `project.json.source.targetTenderId`/`snapshot` 语义/判重；不做跨账号项目共享；不自动上传本地标书文件到平台（平台投标文件 P3）。
12. 不新增壳层路由/原生弹窗/第五反馈渠道；不调用 `/api/v1/radar/admin/*`；不私改 P1 归档只读/冲突/权限文案结构；不改业务代码/测试（本稿仅文档）。

### E.2 待 owner 拍板的开放问题（只留 3 条）

| # | 问题 | 本稿建议 | 影响 |
|---|---|---|---|
| Q1 | **P2 范围切分是否接受**（含报价/平台投标文件/投标记录移 P3）？ | 建议接受本稿 §0/§B.2 切分：P2 = P2-News + P2-CRM-A（机会/客户只读/联系人挂 account/内嵌时间线/漏斗摘要仅有平台计数/导入标书 opportunityId）；报价、平台投标文件、投标记录、全局时间线页、台账页、完整漏斗页、合同审核/知识衔接、多公告合并拆分 UI 全归 P3，P2 不做占位。 | 实施拆包、排期、P2 是否会出现相关区块 |
| Q2 | **阶段枚举冻结 6 值是否够用**（合同审批等是否需要额外阶段）？ | 建议 P2 冻结 `lead/following/bidding/submitted/won/lost`；合同/审核作为 P3 独立流程挂接，不塞入阶段；后续如加阶段由平台迁移统一加。 | 平台契约、桌面标签/筛选/状态机 |
| Q3 | **客户资料团队共享 + 桌面只读口径是否确认**？ | 建议确认：客户默认团队共享、无暗私客户；桌面 P2 客户/别名只读（不做新建/编辑/合并/疑似重复确认 UI），联系人可读写且挂 account；疑似重复由平台管理员管理台确认/合并；原始采购人留公告层。 | 客户页按钮、权限口径、管理台边界 |

### E.3 已定口径（本轮 owner/平台 draft4 裁决，不再作为开放问题）

- **资讯**：默认近 30 天走服务端兜底（桌面默认省略 from/to，不自己算）；服务端 limit 1..100、桌面单次自限 ≤50（客户端上限，不截断输入/UI 不提供自定义 limit）；`from/to` = Asia/Shanghai `YYYY-MM-DD` 半开，不做本机时区二次过滤/日期分组，按 `publishedAt` 原值展示；信封 `{items, page:{hasMore, cursor?}}`（无顶层 nextCursor/hasMore/total）；错误码 400 `VALIDATION_ERROR`、404 `NOT_FOUND`（废弃 NEWS_INVALID_QUERY/NEWS_NOT_FOUND）；能力位 `/v1/me.capabilities` additive `newsPaging`/`crm`（缺省 false/legacy）；已读 `newsRead: Record<newsId,RFC3339>` 上限 2000 仅 confirmed 账号；`kind` 为 P2 additive 参数并经 `newsPaging` 门控。
- **CRM 契约**：端点 `PUT /v1/opportunities/:id/stage`（不是 PATCH）、`POST /v1/opportunities/:id/archive` 与 `/unarchive`（body `{reason?}`，owner 或 admin）；联系人挂 account：`GET/POST /v1/accounts/:id/contacts`（无 `/opportunities/:id/contacts`）、`PATCH /v1/contacts/:id`；客户 `GET /v1/accounts`、`GET /v1/accounts/:id`；`GET /v1/opportunities` 排序 `updated_at DESC, id DESC`（cursor `(updated_at,id)`，任何机会写推进 updated_at，列表显示更新时间，翻页重复按 `opportunityId` 去重、漏行下次刷新修正）；写回包统一 `{id, revision, archiveState, stage, paused, status, allowedNextStages, adminRollbackStages, opportunityId, tenderId?, ownerId?, ownerName?, accountId?, accountMatch?, creditCodeMissing?}`（客户/联系人写回包 `{id, revision, name, ...实体字段, updatedAt}`）。
- **阶段/归档**：阶段冻结 6 值；按钮只照 `allowedNextStages`；管理员回退单列 `adminRollbackStages`（审计 `opportunity.stage_rollback`、时间线 `stage_changed` payload `rollback=true`）；`paused=true` 仅 `stage=following`，否则 422 `PAUSED_REQUIRES_FOLLOWING`，离开 following 自动 paused=false；旧 `PUT /v1/tenders/:id/status` 写 won/lost 豁免新状态机（active 任意 stage→won/lost 200、审计 legacy），`STAGE_TRANSITION_INVALID` 只用于新端点；放弃归档 reason 用 `manual_abandoned`，管理员 `admin`，sweep `deadline_passed`；归档态仅允许结果回填 `won/lost`（owner/管理员，可任意当前 stage）、批注、导出、读，其余写禁。
- **accountMatch/未关联账户**：`accountMatch`（`exact_credit|exact_name|created`）+ `creditCodeMissing` 显式进机会/客户卡；`exact_name` 固定提示 `客户信息由平台按名称精确匹配建立，待管理员核实/可归并`；`accountId` 可空，未关联客户机会联系人区固定 `该机会尚未关联客户，暂不能添加联系人` 且无添加入口，P2 不提供关联/建客户入口。
- **时间线/多公告/缓存**：机会时间线独立端点 `GET /v1/opportunities/:id/timeline`（顶层数组、P2 不分页、事件形状沿用 P1、排序 `occurredAt DESC, id DESC`）；机会详情不内嵌 `timeline[]`；`/v1/tenders/:id/timeline` 保留并包含同事件 id 的机会级事件；新事件 `stage_changed`/`opportunity_archived`/`opportunity_unarchived`/`account_linked` 及 payload 按 draft4；多公告机会一次机会写一个 sequence 号同值写 opportunity 与所有关联 tender 并镜像 `stage/paused/archiveState/updatedAt`；`source.opportunityId` additive、`targetTenderId` 判重不变；P2 不加 CRM 本地 SQLite 缓存/离线读（公告层 P1 缓存保留）；本机密封联系人保持纯本机独立区块不自动上传；P2 客户/别名只读、联系人可读写挂 account。

### E.4 与 P1 既有口径的同步点（均已按 draft4 定，不需再等平台回复）

1. **能力位 additive**：P1 §0.2/§3.7 的 `/v1/me.capabilities` 四布尔（`lifecycle/delta/annotations/writeIdempotency`）是冻结基线；draft4 追加 `newsPaging`/`crm` 两布尔（缺省 false/legacy）。实现时解析器/测试需 additive 扩展，旧服务端无 capabilities 或旧布尔仍按 P1 legacy/逐位门控；`crm:false` 不显示 P2 导航/不调用 P2 接口，`newsPaging:false` 只走旧无参新闻分支。
2. **账号桶 schema additive**：P1 §2.3/§10.2 #48 冻结账号桶为 `manual/overlays/annotationDrafts`（永不含 `shared/privacy`）；P2 新增 `newsRead: Record<newsId,RFC3339>` 仍为本地账号桶用户数据，需同步 `AccountStoreData`/`parseAccountStore`/`personal.load`/渲染层 normalize 与测试（不改变旧桶 `shared/privacy` 规则、不自动迁移旧条目）。
3. **归档原因枚举扩展**：P1 `archiveReason` 为 `deadline_passed|manual`；draft4 为 `manual_abandoned|admin|deadline_passed`。桌面展示映射需兼容两套：P2 新值 `manual_abandoned`→`主动放弃`、`admin`→`管理员归档`、`deadline_passed`→`截止已过（自动归档）`；P1 旧服务端/旧数据 `manual`→`管理员归档` 兜底；归档写矩阵沿用 P1（归档后禁认领/释放/推进/新分析，允许结果回填/批注/反馈/导出/读）。
4. **旧 status/paused 兼容**：P1 `TenderFollowUpStatus`（`new/following/won/lost/paused`）与 P1 旧状态 UI/文案/测试保留为 legacy 路径；P2 `crm===true` 时桌面只显示 stage 一套真相（`paused` 仅 following 标记），按钮只照 `allowedNextStages`/`adminRollbackStages`；旧 `PUT /v1/tenders/:id/status` 写 won/lost 豁免、旧 `/status` 保持 P1 既有状态事件，不另发 `stage_changed`；归档只读/冲突/权限卡复用 P1 文案结构（是否把「推进状态」全局改「推进阶段」另行统一评估，本稿不私改）。
5. **多公告机会 / P1 缓存联动已定**：P1 写回包是 tender 级全集；draft4 定稿机会写与所有关联 tender 共用同一 sequence 号/revision 并镜像 `stage/paused/archiveState/updatedAt`，delta 与 P1 缓存每条公告都能获得同一最新态，P1 缓存无需新增同步桶/游标；机会写回包统一字段一次回填（不二次 GET），按 P1 规则清 `detail_revision=NULL` 后由 delta/下次详情补全。
6. **P1「不改资讯 UI」范围说明**：P1 §1.2/§0.1#16 的「不改资讯 UI（仅共享传输错误链升级）/P1 不新增资讯 UI」只适用于 P1 范围；本稿资讯参数化/面板/详情/已读属 **P2-News 新范围**（由 `newsPaging` 能力门控），实施时需在 P2 文档/测试标注扩展，避免与 P1 对 news 不动的测试断言冲突。
