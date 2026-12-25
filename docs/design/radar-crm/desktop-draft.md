# 招标雷达 · 资讯（news）读取与已读 + CRM 方向 Desktop 产品草案

- 状态：**草案 v1（docs-only，供 owner 拍板与后续实施拆包；本 PR 不写业务代码/测试/配置）**。
- 基线：Desktop `main@e4453e97`（P1-0..P1-7 已合入；`docs/design/radar-lifecycle-p1/desktop-design.md` 是桌面 P1 唯一口径）。
- 契约依据：`contract-v1.md` v1.1（P1 合并基线，按版本+节号引用）；「P2 对齐口径」指与 PlatformOwner 已对齐但**尚未落入平台 P2 契约文档**的冻结结论。凡是本稿标注「假设/待契约」的接口路径、字段名、权限与能力位，均以平台后续书面契约为准，桌面不单方面当既有事实实现。
- 引用约定：`P1 设计 §X` 指 `docs/design/radar-lifecycle-p1/desktop-design.md`；`contract-v1 §X` 指 v1.1；本仓库路径相对仓库根。
- 硬约束：不写密钥/token/真实账号口令；不改既有 P1 文档；不改业务代码/测试/配置；不自行 merge/rebase 到 main。

---

## 0. 结论摘要（先看这 12 条）

1. **资讯不做生命周期归档**：没有归档页签、归档只读态、归档字段、deadline sweep；服务端只返回 `status='published'` 且未过 `effectiveTo` 的条目，404 就是下线/不可见。
2. **资讯数据只放内存**：列表与详情不落盘、不建 SQLite 表、不做本地同步 token/delta/后台轮询；切账号/登出/重启即丢，离线只用本次会话已加载的内存数据。
3. **资讯已读状态只落本机账号桶**：新增账号桶 additive 字段（提案 `newsRead`，仅 confirmed 账号；旧 OS 桶/local 桶不写、不进 `shared`/`privacy`），不传平台、不跨设备同步；不采用「只在内存」的假已读。
4. **资讯读取参数化 + 分页**：默认时间窗 `近 7 天`（与旧无参语义一致）、`limit=20`（硬上限 100）、`cursor` 加载更多；单条详情走 `GET /v1/news/:id`；排序只认服务端顺序，不在本地重排或编造总数。
5. **旧服务端兼容是硬门槛**：参数化分支与 `/v1/news/:id` 必须先有可判定的能力信号；优先请平台在 `/v1/me.capabilities` 或租户 features additive 一个 `newsPaging` 能力位；同时客户端必须防「旧服务端忽略参数返回顶层数组被归一化成空页」。能力未确认时走无参 `listNews()` 旧形状。
6. **`kind` 过滤是待契约项**：已合并 contract-v1 §3.1#17 只列 `from/to/limit/cursor`，没有 `kind`；平台口头对齐会增加 `kind`（当前平台 kind 值域为 `policy`/`news`）。桌面只在平台契约/能力确认后发送与显示过滤，不先发一个可能被旧服务端忽略的参数。
7. **CRM 信息架构演进**：保留 `招标雷达` surface 与 P1 公告详情/同步/导入能力，在其上增加二级导航：**P2** 上线「机会（Opportunity 工作台）」「客户（Account）」，机会详情内嵌「时间线、联系人、报价、投标文件/标书项目链接、投标结果回填」；**P3** 再做全局时间线页、台账页、完整阶段漏斗看板、合同审核/知识衔接。
8. **阶段是唯一业务真相**：`lead → following → bidding → submitted → won / lost`；归档用独立 `archiveState`，不用阶段表达；`paused` 不是阶段，P2 团队机会界面不出现 paused 选项/筛选/标签；`lost` 只表示未中标，「主动放弃」用归档表达。
9. **旧字段过渡**：`TenderFollowUpStatus`（`new/following/won/lost/paused`）冻结为兼容字段，只由平台单向同步；P2 有 `stage` 时桌面只显示 stage；响应缺 `stage` 但带旧字段时按映射表推导显示（`paused→following`，仅提示「旧状态：已暂停」），不把 paused 当阶段；P1 旧服务端（无 P2 能力）继续沿用 P1 旧状态控件并在界面标明「旧平台状态」，不伪装成 P2 阶段。
10. **写路径完全复用 P1 机制**：阶段/结果/放弃归档/联系人/报价等写入都回平台；沿用 `WriteGate` 只包请求、打开确认模态捕获 `expectedRevision`、`If-Match: W/"<revision>"`、每尝试一个 `Idempotency-Key`、409/428 常驻 `DecisionCard` + 最多 1 次自动补全详情、不自动重放、归档只读卡与 403 文案原句（P1 §5.2–§5.6、§9.2）；无离线写队列、无本地合并、无前端自算可见性/过期/权限。
11. **客户 Account 是平台实体**：统一社会信用代码或规范化全称精确匹配；别名表可逆；模糊只出「疑似重复 · 待管理员确认」；公告层保留原始采购人字符串，`accountId` 只是引用；默认团队共享，桌面不提供暗私客户，也不做合并/模糊判定 UI。
12. **拆表承接 facade 不变式**：`/v1/tenders/:id` 及 P1 所有子路径继续可用（映射到机会）；`project.json.source.targetTenderId` 语义不变；`opportunityId`/`stage` 只加不改。桌面需要在 P2 契约里确认 `kind`、news 能力位、机会/客户/联系人/报价/投标文件接口、机会写回对 tender revision 的联动规则。

---

## A. 资讯（news）

### A.1 现状基线（可核对事实）

- 现有资讯区是股票行情式横向滚动 `Ticker`：`apps/desktop/agents/tender-radar/surface/components/radar-ticker.tsx`；只滚动前 12 条（`TICKER_MAX_ITEMS = 12`），空数据显示 `暂无动态`，悬停/focus/触摸/页面隐藏暂停动画，`prefers-reduced-motion` 时提供左右翻页按钮。
- 现状数据流：`index.tsx` 的 `loadSettings` 并行调 `client.getUsage()` 与 `client.listNews()`（无参旧接口），只把结果放在内存 state `news`（`index.tsx:283`）；失败写入 `settingsError`（`动态暂不可用：{原因}`），与额度错误共用 `设置读取失败` 卡片；切账号时清空 `news`（`index.tsx:654-657`）。
- 现状点击：`index.tsx:2826-2828` 把 `onOpen` 接到 `setNewsItem`；`:3084` 用 `ConfirmModal` 展示 `title/summary/source · publishedAt`，唯一主动作 `打开原文`（`safeExternalUrl` 无效时 `operationError = 新闻链接无效`）。没有分页、没有详情接口、没有 kind 过滤、没有已读状态、没有离线保留。
- 契约/客户端已有基础：`packages/connectors/src/tender-radar/types.ts:703-735` 已定义旧 `NewsItem`、新 `NewsAdditiveFields`、`NewsDetailItem`、`NewsPage`；`client.ts:510-547` 已有 `listNews`（无参旧分支）、`listNewsPage`（参数分支，当前要求至少一个 from/to/limit/cursor）、`getNews`；`normalize.ts:623-681` 已按分支归一化并剔除 `snapshotKey/rawSnapshot/overrideJson`；相关契约单测已在 `packages/connectors/test/tender-radar-p1-1b-p1-3-contract.test.ts`。
- 缺口：`NewsListQuery` 没有 `kind`；`normalizeNewsPage` 对顶层数组会返回 `{items: [], page:{hasMore:false}}`（旧服务端若忽略参数返回数组会被误当成「空页」）；renderer 没有消费参数化分支/详情/已读；`/v1/news` 的 403 会落入 P1 整片读 403 分支（见 §E 冲突点）。

### A.2 目标契约与能力边界（假设标注）

| 项 | 桌面承接口径 |
|---|---|
| `GET /v1/news` 无参数 | 旧分支不变：顶层数组、近 7 天 20 条、仅旧 7 字段 `id/category/title/summary/url/publishedAt/source`（不加新字段）；0.1.7 兼容 |
| `GET /v1/news` 带参数 | 返回 `{items, page:{hasMore, cursor?}}`，item = 旧 7 字段 + `kind/issuer?/channel?/effectiveFrom?/effectiveTo?/revision`；时间边界半开 `[from,to)`；`status='published'` 且 `effective_to IS NULL OR effective_to > now`；排序 `publishedAt DESC, id DESC`；`limit` 1..100 默认 20；cursor opaque；只消费弱 ETag 时按同请求指纹，不写任何本地 token |
| `GET /v1/news/:id` | 顶层对象同上字段；仅 `status='published'` 可读，不受 7 天窗口限制；`ignored`/不存在 404 `NOT_FOUND`；桌面不展示 `snapshotKey/rawSnapshot/overrideJson`（normalize 已防） |
| `kind` 参数 | **待平台契约补文**：当前 contract-v1 §3.1#17 只列 `from/to/limit/cursor`；对齐口径要加 `kind`。桌面仅在平台确认 `kind` 参数与能力位后发送；值域按平台当前内容类型 `policy`（显示「政策」）/`news`（显示「新闻」），未知值中性显示原值，不猜 |
| 能力探测（legacy） | 推荐平台 additive：`/v1/me.capabilities.newsPaging: boolean`（或 `GET /v1/config/tenant.features.newsPaging`）。桌面规则：能力缺失/未确认 → 只调无参 `listNews()` 旧分支；能力为 true → 才调参数分支与 `/v1/news/:id`。**防御**：如仍收到顶层数组，按旧分支数据展示并置本次会话为 legacy，**绝不归一化成空页**；实现时需要 wrapper/归一化能区分「数组」与「对象空页」 |
| 权限 | 默认沿用雷达读权限（401 清票引导重登；403 走 P1 读 403 整片分支、不清登录令牌）。**待确认**：若平台给资讯单独权限/单独 403，应豁免 P1 清 tender 缓存分支（§E C4） |
| ETag/304 | 仅可选优化：资讯非同步读取，不做本地持久缓存；桌面可用同页同参数 ETag 复用内存响应，换筛选/cursor/账号立即丢弃；不得把 304 当空数据，不得写 syncToken |

### A.3 默认时间窗、请求参数与分页

- 常量提案：`NEWS_WINDOW_DAYS = 7`、`NEWS_PAGE_LIMIT = 20`、`NEWS_PAGE_LIMIT_MAX = 100`、`TICKER_MAX_ITEMS = 12`（保持现状）。
- 首次加载：`from = 本地当前时间 - 7×24h`，按 RFC3339 带本地时区偏移发送（不假设 UTC `Z`，按瞬时比较）；省略 `to`（与旧分支「近 7 天且无上界」一致；平台若强制要求 `to` 再按契约补）；`limit=20`；不带 `cursor`。若用户手动刷新：重新按当前时间计算 `from`，重置 cursor 与列表（保留本会话已读 id）。
- 加载更多：复用首次的 `from` 与 `limit=20`，带上一页 `page.cursor`；`page.hasMore=false` 或 `cursor` 缺失/与上次相同或新页无新增 id 时停止并标已到底。桌面验证并截断 `limit` 不能超过 100（UI 不提供自定义 limit）。`MAX_PAGES` 不做自动循环拉全量，只由用户点击加载；单次点击在飞行中 disabled + 同步 ref 防连点。
- 不本地重排、不按 id 排序；追加时按 id 去重但保留服务端顺序；不显示平台未给的 `total`，只显示 `已加载 N 条`/`已显示全部（N 条）`。
- 切账号（P1 `account-changed` 路径）：递增阅读 epoch，清空内存 `news`、已加载页/cursor/filter、详情状态与已读映射，再按新账号 confirmed 状态重载；旧账号晚到的响应不得覆盖新账号（沿用 P1 N-A 守卫，`index.tsx:654-660,849-864` 已有同类 epoch 模式）。

### A.4 界面行为

**1) 顶部跑马灯（现有 `Ticker` 保留）**

- 位置/形态不变：左端状态点 + `产业动态`，横向跑马灯展示当前首屏前 12 条（`news.slice(0,12)`），空/加载/错误分开（见 A.5）。
- 入口扩展：label 区域（或 label 右侧 `查看全部`）可点击打开「动态面板」；面板列出当前已加载的全部条目。`kind` 过滤只在参数化能力 + `kind` 契约确认后显示，过滤条件 `全部 / 政策 / 新闻`，切换过滤时重新从首屏请求（`from` 同窗口、`kind=policy|news`、`limit=20`、无 cursor；重置列表与 cursor）。
- 跑马灯项点击打开单条详情（与现状一致入口，不再直接只弹「打开原文」）；跑马灯本身不展示已读/未读复杂态，未读数只在 label 旁以 badge 显示（`未读 N`，仅当参数化模式和已读状态已成功读取时；读不到就不显示 0）。

**2) 动态面板（P2 新增，surface 内浮层/抽屉，不新增壳层路由）**

- 头部：`产业动态`、kind 过滤（能力满足时）、`刷新`、`关闭`；刷新中按钮 `刷新中…` disabled。
- 列表行：`[kind/category 徽标] 标题`、次行 `source/issuer · publishedAt（本地格式）`；未读条目前有圆点或 `未读` 徽标（仅在已读状态已加载时显示，不把「读不到已读状态」显示成未读/已读）；点击行打开单条详情并标记已读。
- 底部：`hasMore && cursor` 时显示 `加载更多`（loading 时 `加载中…` disabled）；加载更多失败不清空已加载行，底部常驻行 `加载更多失败：{原因}` + `重试` + `关闭`（`shared/feedback` 的 `DecisionCard` 或固定槽位，不自动消失）；已到底显示 `已显示全部（{N} 条）`。
- 空态：成功且无数据 `当前 7 天没有动态` + `刷新`；过滤后无数据 `没有「政策」动态` + `查看全部`。
- 旧服务端/能力未确认：面板仍可列出无参旧接口返回的最多 20 条；不显示 kind 过滤、不显示加载更多，提示行 `当前平台只支持最近 7 天的动态列表`；详情只读本地列表字段（不调 `/v1/news/:id`）。

**3) 单条详情（复用现有模态/浮层骨架，不改路由）**

- 打开即展示列表已知字段（标题、category/kind、summary、source/issuer、publishedAt），参数化模式同时发起 `GET /v1/news/:id`：加载中固定 `StatusSlot` `正在读取动态详情…`；成功后用详情覆盖/补全 `issuer/channel/effectiveFrom/effectiveTo/kind/revision`（不显示 revision）。失败不清空已知内容：
  - 404：常驻 `DecisionCard`（或详情内固定错误行）`这条动态已下线或不再可见`，不显示网络错误文案、无重试按钮（可关）。
  - 403：按 P1 读 403 统一分支（见 A.2/§E）；401：引导重新登录；5xx/离线：保留列表字段 + 常驻 `详情读取失败：{原因}` + `重试`（手动）+ `关闭`。
- 字段展示：标题；`category`/`kind` 中文标签；`summary` 多行保留（空时 `平台未提供摘要`）；`source`/`issuer`/`channel` 有则显示（`来源：… · 发布方：… · 渠道：…`）；`publishedAt` 本地格式；`effectiveFrom/effectiveTo` 有则显示 `生效时间：{from} 至 {to}`（只缺一段就只显示已知一段；都不显示），**不计算「已生效/已过期」业务结论**；缺字段（旧服务端/旧项）不显示该行、不写「未知」占位（空缺字段与 null 分开，遵守证据规则）。
- 动作：`打开原文`（仅当 `url` 非空且通过 `safeExternalUrl`；否则 disabled + title `平台未提供原文链接`；URL 非法给 `新闻链接无效`，沿用现有）；`标为未读`（已读后显示；点击只改本地已读状态）；`关闭`。
- 打开详情即标记已读（写账号桶本地状态，成功后才在 UI 确认已读；写失败见 A.5）；`标为未读` 只删该条本地已读记录。已读状态与外部「打开原文」成功与否解耦，不因为外链失败回滚已读。

### A.5 已读状态（本地账号桶）

**约束**：已读状态不能只在内存；但资讯内容不落盘、已读状态不上平台、不写入旧 OS 桶/`shared`/`privacy`。

- **存储位置（提案，待 owner 确认字段名）**：当前 confirmed 账号桶 `personal/accounts/<accountKey>/store.json` 新增 additive 字段 `newsRead`：
  ```json
  {
    "newsRead": {
      "<newsId>": "<RFC3339 读取时间>"
    }
  }
  ```
  等价结构可为 `{ids: string[], updatedAt?: string}`，二选一在 P2-news 实现前定稿；本草案推荐 `Record<newsId, RFC3339>`，便于按时间裁剪与保留最近记录。
- **校验/上限**：键满足 `safeLocalId`（复用 `tender-radar-personal-store.ts` 的 id 规则）；时间 RFC3339 合法；单桶最多 `NEWS_READ_MAX = 2000` 条（超限按读取时间升序裁剪最旧，保留最新；读取时丢弃非法条目，不因单条坏数据丢弃整桶）；空对象可省略/归一化为 `{}`；不含联系人/正文，不需要隐私拦截；JSON 体积上限沿用 agent-data 单文件 8MB 约束。
- **账号规则**：只对 `resolveAccount().state === 'confirmed'` 写入；`local`（无票 loggedOut）不展示资讯、不写旧桶；`unconfirmed` 拒绝读写（返回 `IDENTITY_UNCONFIRMED`，文案沿用 `当前账号尚未确认，请联网后重试`），UI 显示 `正在确认账号…`。账号登出/切换时账号桶保留但不可见，同账号重新登录后恢复已读；不迁移、不复制、不写入 `shared`。
- **主进程 local actions（提案）**：`radar.news.read.get`（返回当前账号 `newsRead`，不含 userId 原文）、`radar.news.read.mark`（`{id, readAt}`，原子 upsert 单键 + 裁剪）、`radar.news.read.unmark`（原子删键）；全部走账号桶 `personal.mutate` 的 fenced 原子写，失败不静默。`personal.load` 合并视图需保留并返回 `newsRead`；所有账号桶重写路径（migration copy/手动增删商机/批注保存/草稿保存/`personal.archive` 的当前桶操作等）必须保留 `newsRead`，防止被旧 `parseAccountStore` 白名单重建时丢掉（P1 §2.3 的教训）。渲染层 `surface/personal-store.ts` `normalize` 同样放行并校验。
- **UI 语义**：已读状态只有收到主进程返回/写入成功后才更新；本地写失败时显示一次性或常驻提示 `已读状态未保存到本机`（`shared/feedback`），不把未保存状态伪装成已保存；读失败时列表不显示未读圆点/未读计数（「未加载」不是「全部未读」）。
- **保留/清理**：保留最近 2000 条足够覆盖 7 天窗口滚动；不提供「清空已读」入口（如需，P3 再加）；账号桶显式清除时才删除。

### A.6 加载/空/错/离线状态（逐条文案）

| 状态 | 触发 | 显示（不改用系统原生弹窗，错误常驻手动关闭） |
|---|---|---|
| 加载中（首次） | 参数化或旧分支请求在飞 | ticker：保留现有形态，label 状态点 busy + 文案 `正在加载动态…`；面板内 `正在加载动态…`；**不显示 `暂无动态`** |
| 成功空 | 请求成功且 items 为空 | ticker `暂无动态`；面板 `当前 7 天没有动态` + `刷新`（旧分支同文案，不加「7 天」也可：`暂无动态`） |
| 当前离线（有内存数据） | 网络失败/超时且本会话已加载过 | 保留内存条目；ticker 状态点 warn + `离线`；面板内固定 `离线 · 显示本次会话已加载的动态`；不用「加载失败」冒充 |
| 当前离线（无内存数据） | 网络失败/超时且从未加载/重启后 | ticker 空态 `离线，动态需联网查看` + `重试`（固定槽位/行内动作，不把平台回答成「暂无」）；面板同文案 |
| 平台报错 5xx | 服务端错误 | ticker 保持上次成功内容（若有）；状态条/面板常驻 `动态暂不可用：{describeFailure 文案}` + `重试` + `关闭`；不写进 `设置读取失败/额度` 卡片（把 usage 与 news 错误解耦） |
| 429 | 频率限制 | 常驻 `操作太频繁了，请稍后重试` + `关闭`，保留已加载数据；尊重 Retry-After |
| 401 登录失效 | 平台票失效 | 沿用 P1 全局 `平台登录已失效，请重新登录` 持久提示，清票/引导登录；资讯不落盘，重新登录后重拉（本次会话未提交的内存内容不承诺保留） |
| 403 无权限 | 读 403 | 默认按 P1 §3.5 整片读 403 分支（若平台确认资讯独立权限则改资讯局部 `当前账号无权查看动态`，见 §E C4）；ticker/面板不显示空态 |
| 详情 404 | `/v1/news/:id` 404 | 详情内 `这条动态已下线或不再可见` + `关闭`；无重试、无网络文案；列表项保留（直到下次刷新自然消失，不本地伪造删除） |
| 旧服务端 | `/v1/me` legacy / 无 newsPaging 能力 / 返回顶层数组 | ticker 用旧 7 字段展示前 12 条；点击走本地详情（无 `/v1/news/:id` 请求、无 kind 过滤/加载更多）；不显示「已同步」类缓存状态；单次提示 `当前平台只支持最近 7 天的动态列表`（面板内，非模态） |

- 重试口径：资讯是非同步 GET，不进 P1 `RadarSyncCoordinator`；传输层沿用 P1 §3.7 非同步 GET 单层策略（默认最多 1+2 次 HTTP），渲染层 `maxRetries=0` 不叠加；无后台自动轮询/无定时刷新；用户点重试/刷新才再发起。
- 所有提示只用 `shared/feedback` 四渠道（`StatusSlot`/`NoticeToast`/`DecisionCard`/`PayloadDialog`）；浅色/深色按 `--fb-*` 令牌验证对比度；错误不自动消失、必须手动关闭；不调用 `alert/confirm/showMessageBox`。

### A.7 资讯明确不做

- 不做归档、归档字段、归档页签、归档只读态、deadline 自动清理/复用商机 sweep。
- 不落盘资讯列表/详情（无 SQLite 表、无本地文件缓存）；不做本地同步 token、delta、增量游标、后台轮询/SSE/推送、离线写。
- 不做服务端已读状态、跨设备同步、未读通知/桌面 toast 提醒。
- 不做收藏/素材/进知识库（归以后的新实体）；不做摘要生成/AI 改写；不内嵌原文 webview，只通过 `safeExternalUrl` 打开系统浏览器。
- 不做新闻源管理/启停/新增（管理台职责，桌面只读）；不做全文搜索、自定义日期范围选择器、排序切换、多选批量操作。
- 在平台契约未补 `kind` 前不发送 `kind` 查询参数；不猜平台 kind 枚举之外的值。
- 不把旧服务端数组响应当成「空页」，不显示假已同步/假已读。

---

## B. CRM 方向：信息架构与导航

### B.1 数据主轴与术语（先消歧）

| 概念 | 平台实体 | 桌面展示/职责 |
|---|---|---|
| 客户 | Account | 采购方主体；默认团队共享；统一社会信用代码/规范化全称精确匹配；别名表可逆；模糊只出「疑似重复 · 待管理员确认」；不存暗私客户 |
| 项目 | Project（客户/采购项目） | 平台项目层，用于归集公告；**与桌面「标书项目」同名不同物**，界面文案凡指 bid-writing 工作区一律写「标书项目」，CRM 层写「采购项目」或只在详情显示项目字段 |
| 公告 | Tender | 不可变、版本化事实（原文/附件/内容版本 `contentVersion`）；原始 `purchaser` 采购人字符串永久留在公告层；`accountId` 只是引用 |
| 机会 | Opportunity | 销售机会，可关联多条公告；阶段、归档、认领/负责人、结果、报价、投标等 CRM 状态挂在机会层；`opportunityId` 只加不改 |
| 投标 | Bid / 标书项目 | 投标动作与投标文件；与本地标书写作 `project.json` 通过 `source.targetTenderId`（不变）与 additive `source.opportunityId` 衔接 |
| 合同/审核 | Contract/Review | 现有合同审核智能体；P3 做衔接入口，不在 P2 内嵌 |
| 知识 | Knowledge | 现有知识库/记忆；P3 才谈「素材进知识」 |
| 活动时间线 | Timeline | 平台事件投影，贯穿公告/机会/客户/联系人/结果/报价/批注/导出/归档等；服务端排序 `occurredAt DESC, id DESC` |

### B.2 导航与页面演进（P2 vs P3）

**总原则**：不改壳层（顶栏/左栏/会话模型）；在 `tender-radar` surface 内、跑马灯下方增加二级导航；保留 P1 的公告列表同步缓存、公告详情页、导入标书与账号归属规则。默认入口按平台能力切换：

- 平台 P2 机会接口可用（能力/字段确认）：默认进 `机会` 工作台；`公告` 仍可切回完整 P1 列表（公告事实流/搜索/归档活跃分段/本机手动商机）。
- 平台未就绪/旧服务端：不显示 P2 导航项，默认仍是 P1 `招标雷达` 公告列表（legacy 降级明确，不显示空壳页）。

| 入口/页面 | 阶段 | 内容与验收要点 |
|---|---|---|
| `机会`（默认工作台，P2） | P2 | 平台机会列表；列：阶段徽标、机会标题、客户名、关联公告数、最近截止（仅显示平台字段，不前端推算）、负责人/认领、更新时间；筛选：阶段、客户、关键词、仅我负责/全部；归档独立分段 `活跃/已归档`（沿用 P1 归档分段视觉与只读语义，不出现 paused）；顶部阶段漏斗摘要条仅在平台提供 `countsByStage` 时显示并标 `平台统计`，否则不显示或仅显示已加载计数并明示；服务端分页 `加载更多`，不编造总数 |
| `公告`（P1 列表保留，P2 改造） | P2 | 现有 `RadarList` 行为/搜索/归档分段/已移除计数条/已导入打开保持；每行若带 `opportunityId/stage` 可显示阶段小徽标并可跳转对应机会；继续显示「本机手动商机」（仅本机范围，不进机会/客户/漏斗统计） |
| 机会详情（P2） | P2 | 见 §B.3：阶段、结果回填、放弃归档、关联公告、联系人、报价、投标文件/标书项目、时间线、批注/详评跳转；归档只读横幅复用 P1 |
| `客户` 列表/详情（P2） | P2 | 客户列表：显示名、统一社会信用代码（平台给了才显示）、别名数、关联机会数（平台字段或详情内页）、`疑似重复 · 待管理员确认` 只读标签；搜索走平台查询 `q`；无本地新建/合并按钮。客户详情：客户信息/别名（只读）、关联机会列表、联系人（平台）、时间线（P2 复用时间线组件按客户过滤）、原始采购人对照说明 `公告里的原始采购人名称保留不改，客户归并由平台完成` |
| 阶段漏斗摘要（P2）/ 阶段漏斗页（P3） | P2 摘要 / P3 页面 | P2：机会页顶部平台统计条（各阶段计数/可点击筛选）；P3：独立漏斗页（趋势/转化/按负责人，需平台聚合接口）；**任何情况下不用已加载局部页自算平台总数** |
| 活动时间线（详情内 P2 / 全局页 P3） | P2 内嵌 / P3 全局 | P2：机会详情、客户详情内嵌时间线，数据来自平台；沿用 P1 时间线事件渲染与未知 kind 降级、不本地重排；P3：全局时间线入口（跨客户/机会/公告，按实体/操作者/类型/日期筛选） |
| `台账`（P3） | P3 | 投标/合同/导出台账列表与导出（平台提供台账数据；P2 不做假台账，现有导出仍走 P1 详情/导出流程） |
| 合同审核 / 知识衔接（P3） | P3 | 机会/投标 → 合同审核会话、知识素材的显式入口；P2 只保留现有标书写作/合同审核助手入口，不做数据自动沉淀 |

**现有列表/详情/导入标书的演进**：

- `RadarList`：语义从「公告=商机」演进为「公告事实流」+ 新增 `机会` 工作台；P1 的搜索/筛选/归档/移除提示/已导入打开全部保留；不把机会层的阶段/客户合并逻辑塞进公告缓存行；公告行可显示平台给的 `stage` 徽标（只读），点击机会跳转到机会详情。
- `RadarDetail`：保留为公告详情（原文/团队详评/批注/附件/时间线/相似案例/导入标书），入口可从机会详情的「关联公告」打开；机会详情不是第二套公告事实页，不复制公告原文/附件/详评。
- 导入标书：`bidImportTender` 流程与 P1 §8 完全不变（`targetTenderId` 判重、账号归属、旧 local 认领、`snapshot`、打开已有项目零网络）；机会详情内新增 `标书项目` 区块，显示已导入项目并可打开/导入（多公告机会需先选公告，见 §C.4）。

### B.3 机会详情页（P2 核心）

**页面骨架（从上到下，归档横幅固定保留在流内固定位置，不挤布局）**：

1. **头部**：机会标题、客户名（可点击进客户详情）、阶段 pill、`已归档` 徽标（若有）、负责人/认领信息（显示名规则沿用 P1：优先本地已知 `ownerName`，否则「已认领（其他成员）」，不渲染短 userId）、更新时间；右侧 `刷新`（或随详情自动刷新）。
2. **归档固定横幅（仅 archived）**：复用 P1 `ARCHIVED_BANNER_NOTE` 原文与样式（含「不能认领、推进状态或生成新详评」；如要把「状态」统一改「阶段」属全局文案变更，列 §E C6 待 owner 确认，不私改）。归档结果回填前提示复用 P1 未认领文案 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（仅在 `claimedBy` 为空 + 归档态显示，不依赖当前账号角色/ID）。
3. **阶段卡（写入口）**：
   - 显示当前阶段（`线索/跟进/投标中/已投标/已中标/未中标`）与阶段变更入口 `更改阶段`（或下拉 + 确认；归档态该入口只剩 `回填中标结果`/`回填未中标结果` 结果动作，其他阶段不可选）。
   - 写入口要求：点击/选择阶段 → 打开 `ConfirmModal`（捕获 `expectedRevision = opportunity.revision`、`expectedArchiveState`、预生成 `idempotencyKey`）→ 确认时先同步 `WriteGate.acquire(key)` 再发请求，同一拍连点 N 次只发 1 次；请求头 `If-Match: W/"<expectedRevision>"`（若平台 P2 写接口强制）与一个 `Idempotency-Key`；成功后按响应回填阶段/归档字段/revision，并刷新/回填关联 tender 缓存（见 §D.2 #5）；失败保留输入并按 P1 冲突/归档/权限/失败卡处理，不自动重放。
   - 可选阶段来源：若平台提供 `allowedTransitions`/`allowedActions`，按平台字段渲染可选项；不提供则列出 6 阶段由服务端裁决，400/409 常驻可读错误卡，不在前端自算权限/资格。
   - 阶段确认文案表（动作即事实，不写「只改一个字段」除非确实没有附加项）：
     | 动作 | 标题 | 正文 | 主按钮 |
     |---|---|---|---|
     | 推进/更改阶段 | `更新机会阶段` | `把阶段改为「{阶段中文}」。阶段变更会同步平台商机状态；不新建分析、不改公告原文。` | `确认更新` |
     | 结果回填（won/lost） | 归档行沿用 P1 `回填中标结果`；活跃行沿用 P1 `更新跟进状态`（如 P2 要把活跃结果也统一叫「回填中标结果」，属全局文案决定，列 §E C6） | 归档行沿用 P1：`把结果回填为「{已中标/未中标}」；归档商机只能回填中标或未中标结果，其它状态不可改。`；活跃行沿用 P1：`把跟进状态改为「{label}」，可附一条结果说明（≤4000 字）。不新建分析、不改商机其它内容。` + 可选 `结果说明（选填，≤4000 字）` textarea | `确认回填` / `确认更新`（按 P1 对应文案） |
     | 放弃并归档 | `放弃并归档` | `归档后仅支持回填中标/未中标结果、追加批注、提交反馈与导出；不能推进阶段、认领或生成新详评。`（复用 P1 归档写矩阵文案，不承诺可恢复） | `确认归档` |
   - 阶段标签与旧字段：见 §C.1 映射表。`lost` 只表示未中标；「主动放弃」不提供 `lost` 选项，走 `放弃并归档`。
4. **投标与结果区**：
   - 投标记录（平台字段：投标时间、递交方式/报价摘要、结果、备注；字段不存在则不显示，不编造）；`回填中标结果/未中标结果` 动作（也接受在阶段选择 won/lost 时触发同一确认）；结果说明按 P1 规则：先 trim 再按 Unicode 码点 ≤4000 本地预检（不设 HTML 原生 4000 截断），超限阻断请求数 0 显示 `结果说明不能超过 4000 字`；服务端 400 兜底；`note` 只走新接口或 P1 白名单放行（若走 facade `/status` 保持 P1 `exactKeys(['status','note'])`）。
   - 归档态：仅 `won/lost` 回填可提交（owner/管理员服务端裁决）；其余阶段入口 disabled + 文案 `已归档 · 仅可回填中标/未中标结果`；普通成员 403 按 P1 专属文案常驻卡，请求数 1、不重试。
5. **关联公告区（N 条）**：
   - 每条公告卡片：标题、采购人原始字符串、截止、`contentVersion`、公告可见/移除状态（来自 P1 facade/removed 机制；归档是机会层状态，不在公告层伪造）；点击打开 P1 公告详情（公告原文/附件/批注/详评/相似案例/导入标书）。
   - 多公告机会显示 `多条公告由平台归并到同一机会` 说明（只读）；P2 桌面**不提供**前端合并/拆分公告操作（合并规则与合并 UI 由平台管理台/后续版本负责，见 §E 明确不做）。
   - 公告层原始 `buyer` 与机会的 Account 名称可能不同：同时显示时用 `客户：{account 显示名}` 与公告卡内 `采购人：{原始 buyer}`，并提示 `原始采购人保留在公告中，客户归并由平台完成`。
6. **联系人区（平台 CRM 联系人）**：
   - 列表显示平台返回字段（姓名、职务、电话/邮箱等——按平台权限/脱敏策略原样展示，桌面不再二次脱敏/拼装）；空态 `还没有联系人` + `添加联系人`（若平台允许）；行操作 `编辑`/`删除`（平台返回 `canEdit`/允许动作才显示；服务端 403/409 仍权威）。
   - 新增/编辑用 `ConfirmModal` 或 surface 内表单；提交走平台写接口（假设与 P1 同并发约定：带 revision/If-Match + 幂等键；若具体实体只有自己的 revision，按平台响应字段捕获）；成功后按响应回填并保持列表顺序（服务端顺序）。
   - **本地联系人隔离**：既有本机密封联系人（`local-contact-card`，只在本机）不自动上传、不与平台联系人合并；若某机会/公告仍有本机联系人，折叠显示在 `本机联系人（仅本机）` 区块，保留删除本机联系人的现有流程，文案 `本机联系人不会自动同步到平台客户；需要共享请在平台联系人中重新录入`（不提供一键上传，避免隐私越权）。
7. **报价区**：
   - 平台报价记录（金额/币种/状态/有效期/备注/更新人/更新时间——按平台实际字段展示；不显示不存在的字段）。只按平台字段显示状态与有效期，**不前端计算「已过期/有效」**；若平台返回 `expired` 布尔/状态则照显示。
   - P2：平台报价 API 就绪时提供 `添加报价`/`编辑`（确认模态 + 并发/权限同 P1）；API 未就绪时显示中性说明 `平台尚未提供报价接口` 的只读空态/占位（不要写「暂无报价」冒充平台确认无报价；区分「未加载/接口未提供」与「空」）。
8. **投标文件与标书项目区**：
   - 本地标书项目：按 `source.targetTenderId`/additive `source.opportunityId` 查找当前账号标书项目（沿用 P1 账号归属与判重；找不到显示未导入），提供 `已导入标书 · 打开`（零雷达网络）与 `导入到标书写作`（多公告机会先选具体公告，`targetTenderId` 始终是真实公告 id，不合成 opportunity id）。
   - 平台投标文件：列文件名/类型/大小/上传时间/来源（平台字段）；下载/预览走平台接口（新窗口/系统打开沿用项目预览策略）；上传/删除按平台 P2 接口与权限（若 P2 未提供，中性说明 `平台尚未提供投标文件接口`，不写假空态，不自动上传本地标书文件）。
9. **活动时间线区（P2 内嵌，可与概览分区/页签切换）**：
   - 消费平台机会时间线（假设 `GET /v1/opportunities/:id/timeline`，或平台确认的聚合接口）；排序事件按服务端 `occurredAt DESC, id DESC`，不本地重排；事件 id 原样作 key（旧四类与 `opportunity-` 等新命名空间沿用 P1 §4.3 规则，不解析/重写）。
   - 事件渲染复用 P1：`annotation`（含 `payload.deleted=true` 显示 `已删除` 不显示编辑/删除入口）、`analysis`、`feedback`、`export`、`attachment`、`archived`/`restored`、`released`、`version`/`claim`/`job`/`followup`、未知 kind 降级 `时间线事件`；多公告机会在事件上显示来源公告标题/短标签（平台 payload 有则显示，不前端拼假来源）。
   - 空态 `还没有活动记录`（仅成功空数组时）；加载失败常驻 `时间线读取失败：{原因}` + `重试`（保留已知内容，不冒充空）。
10. **P1 能力跳转（不复制）**：提供指向关联公告详情的入口查看 `团队详评/批注/原文/附件/历史 L3/相似案例`；机会详情本身不新建另一套批注/附件存储。

### B.4 客户详情页（P2）

- 头部：客户显示名；`疑似重复 · 待管理员确认` 标签（仅平台返回疑似重复标记时；只读、无操作按钮，tooltip `由管理员在平台确认后再合并`）；`统一社会信用代码：{code}`（平台返回才显示；缺失不显示 `未知`）。
- 基本信息：规范化全称/别名列表（可逆别名的只读列；不提供前端编辑/删除别名，除非平台 P2 明确提供且有权限）、关联项目（如平台返回 `projects`）、关联机会列表（点击进机会详情）、关联联系人（复用联系人组件）。
- 原始采购人说明：`公告中的原始采购人名称保留在公告层，不因客户归并而改写。`
- 时间线：复用时间线组件按客户过滤（平台接口）；P2 不强制单独时间线 API，若平台只提供机会时间线则客户详情按关联机会聚合入口展示（不做本地伪聚合）。
- 空态：成功且无关联机会 `这个客户还没有关联机会`（仅成功空态）；加载失败/离线分开文案，不显示空态。

### B.5 与标书写作 / 合同审核 / 知识的衔接

- **标书写作（P2）**：机会详情与公告详情都不复制标书写作能力；通过 P1 `bidImportTender` 导入并在本机 `project.json.source` 记录公告 `targetTenderId`（+ 待批准的 additive `opportunityId`）。打开已有标书项目仍走零雷达网络；机会详情只显示本地项目名/状态与 `打开` 入口，不做项目文件跨账号共享或平台托管。未导入时给 `导入到标书写作` 入口；多公告机会先选公告。
- **合同审核（P3）**：机会/投标成熟后提供显式入口（如从机会详情进入合同审核智能体并带上机会/公告/客户上下文）；P2 只保留现有标书写作与合同审核助手在壳层的既有入口，不做自动跳转/自动建会话/自动归档文件。合同状态与审核结果是否回写机会由 P3 平台契约定义，桌面不提前造字段。
- **知识（P3）**：收藏/素材进知识、公告/投标产物入知识库均归后续新实体；P2 不在机会页面提供「一键入知识」按钮，也不把资讯收藏伪装成知识素材。

---

## C. 交互与口径

### C.1 阶段迁移、`paused` 与旧字段过渡

**阶段枚举（平台校验迁移；桌面只显示 stage 一套真相）**：

| 阶段值 | 桌面标签 | 语义 | 对应 P1 兼容字段 `followUpStatus`（契约 §2.7） |
|---|---|---|---|
| `lead` | 线索 | 尚未跟进 | `new` |
| `following` | 跟进 | 跟进中 | `following` |
| `bidding` | 投标中 | 准备投标 | `following`（DB `status=claimed`） |
| `submitted` | 已投标 | 已递交投标 | `following`（DB `status=claimed`） |
| `won` | 已中标 | 中标结果 | `won` |
| `lost` | 未中标 | **仅指未中标** | `lost` |

- 归档是独立字段 `archiveState='archived'`（`archivedAt/archiveReason`），不是阶段；「主动放弃」走归档，不写入 `lost`。
- 旧状态反向映射（P2 服务端单向同步；桌面过渡期用于缺 `stage` 的响应显示）：`new→lead`、`following→following`、`paused→following`、`won→won`、`lost→lost`。
- **桌面显示规则（三档，按能力/字段推导，不靠布尔记忆）**：
  1. **P2 响应含 `stage`**：只显示 `stage` 中文标签与阶段控件/筛选；完全忽略 `followUpStatus` 用于展示/控件（只作兼容字段读取/防御）；不出现 `paused` 选项、筛选项、标签、下拉项。
  2. **P2 服务端但个别机会缺 `stage`（过渡/局部响应）**：按反向映射表推导显示阶段（单一阶段标签）；若原始 `followUpStatus === 'paused'`，显示 `跟进` 并在 tooltip/次要说明写 `旧状态字段：已暂停，按阶段规则显示为跟进`（不并列第二个状态控件）；写操作仍只发 P2 阶段接口，不回写旧字段；拿到含 `stage` 的响应后自然覆盖。
  3. **P1 旧服务端/无 P2 能力**：继续使用 P1 旧状态控件（含 `paused`），在区域说明标 `旧平台状态`，不把旧状态控件伪装成 P2 阶段；待平台升级并确认 P2 能力后切阶段 UI。此档不新增 `paused` 到阶段界面，仅是旧服务端兼容降级。
- 筛选与统计：P2 `机会` 工作台筛选项 `全部/线索/跟进/投标中/已投标/已中标/未中标`；归档单独分段；不再提供 `已暂停` 筛选。旧 `公告` 列表的 P1 状态筛在 legacy 模式保留，P2 模式团队状态筛选改走机会阶段/公告兼容字段由平台处理（桌面不本地把 paused 当阶段筛选）。
- 列表/详情状态显示只写一套：公告行若只来自 P1 缓存，按规则 2/3 显示对应兼容展示，不出现「跟进 + 已暂停」双徽标。
- 文案/测试影响提示：P1 现有 `model.ts` 的 `STATUS_FILTER_LABELS`/`FilterStatus` 含 `paused`，P2 实现阶段需新增 `Stage` 映射与 `stage` 标签，旧常量仅 legacy 使用（本稿不改代码）。

### C.2 写入口与只读态（沿用 P1，不另起一套）

| 写动作 | 入口/页面 | P2 写接口假设 | 并发/幂等（沿用 P1 机制） | 归档态（archived） |
|---|---|---|---|---|
| 更改阶段 | 机会详情阶段卡 → `ConfirmModal` | 平台 P2 机会阶段写接口（路径待契约；建议 PATCH，新接口强制 `If-Match`+`Idempotency-Key`） | 打开模态捕获 `expectedRevision`；`WriteGate` 只包请求函数；同拍 N 次=1 次；失败/409 不自动重放 | **禁**（除 `won/lost` 结果回填）；本地先禁用/拦截请求数 0，服务端兜底 409 `TENDER_ARCHIVED` 或 P2 对应码按 P1 归档卡 |
| 回填结果（won/lost + note） | 机会详情阶段/结果区；选择 `won`/`lost` 触发确认 | P2 机会结果接口或 P1 `/v1/tenders/:id/status` facade（若走 facade，保持 P1 语义与权限） | 同上；`note` trim 后 Unicode 码点 ≤4000 本地校验；`status.note` 白名单不变 | **允许**（仅 owner/或 `CanClaimAny` 服务端裁决；未认领归档确认前固定提示复用 P1；403 专属文案复用 P1，请求数 1 不重试） |
| 放弃并归档 | 机会详情更多菜单/阶段卡次要动作 → `ConfirmModal` | P2 平台归档端点（需平台 P2 契约明确销售权限；P1 归档端点桌面未调用） | 同上；归档失败保留确认框/错误卡可重试（同尝试同 key）；不自动重试 | 已归档不显示此动作 |
| 认领/取消认领 | 机会详情头部/公告详情（P1 现有） | 沿用 P1 `/v1/tenders/:id/claim` facade（映射机会） | 沿用 P1 §5.1/5.2/5.4 | **禁**（复用 P1 disabled 文案 `已归档 · 不能认领`/`已归档 · 不能取消认领`） |
| 联系人新增/编辑/删除 | 机会详情/客户详情联系人区 | P2 联系人接口（假设带实体 revision/If-Match） | 复用模态捕获 expectedRevision、单飞 gate、`If-Match`/幂等键、409/428 卡；服务端 403 动作级卡 | 归档机会：是否允许新增/修正联系人由平台 `allowedActions`/服务端裁决（**待平台确认**）；桌面不自行按角色推断，平台未返回允许动作时默认隐藏编辑/删除并保留只读列表 |
| 报价新增/编辑 | 机会详情报价区 | P2 报价接口（契约待定） | 同上（按平台返回 revision/并发约定，无字段则服务端权威错误卡） | 待平台确认；无 API 时中性占位，不显示假空/假成功 |
| 投标文件上传/删除/关联标书项目 | 机会详情投标文件区 | 平台 P2 投标文件接口（待定）+ 本地导入标书（P1） | 平台写按 P1 机制；本地导入标书仍走 P1 主进程唯一提交点与零网络打开 | 本地标书项目仍可打开；平台投标文件按平台允许动作 |
| 批注/反馈/导出 | 关联公告详情（P1 页签） | 沿用 P1 | 沿用 P1 §5/§6 | 允许（复用 P1 归档矩阵） |

**只读态与一致性规则**：

- 所有机会/客户/联系人/报价/投标文件写按钮在离线、归档禁止项、只读状态下：视觉 disabled + `title` 说明原因 + 请求路径 gate/前置检查拦截（请求数 0，遵守证据规则「不可用≠置灰」）。
- 归档只读卡片、409 `REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED`/428 `PRECONDITION_REQUIRED`/409 `IDEMPOTENCY_CONFLICT`、403 权限卡**全部复用 P1 `shared/feedback` 的 `DecisionCard`/`ConfirmModal` 组件与文案结构**（不新建第二套错误卡）；机会 P2 冲突摘要行沿用 P1 格式，仅把「状态」字段替换为「阶段」并补充客户名（若需逐字保持 P1，见 §E C6 统一文案决定）。
- `applyConflictCurrent` 等价逻辑：若 P2 错误信封 `error.current` 仍用 P1 的固定 13 键集，复用现有 `normalizeConflictCurrent`/`applyConflictCurrent` 处理 tender 缓存行；若 P2 新增 opportunity current 形状，按同一原则用服务端事实字段合并、清详情完整性标记、最多自动补全 1 次不带 If-None-Match 的详情、保留草稿/输入、不自动重放；具体字段待平台 P2 契约冻结（列入 §E）。
- 离线：机会/客户/联系人/报价/投标文件页面若没有本次会话内存数据，不落盘假缓存；公告层已有 P1 团队缓存仍按 P1 显示只读并标离线；所有写按钮禁用 + `当前离线，联网后才能提交`；不排队、不自动补发。
- 权限：读 403 默认走 P1 §3.5 统一分支；写 403 动作级常驻卡不清缓存、不改 token、不重试；403 文案复用 P1 动作语义（联系人/报价/阶段等新增动作措辞按服务端返回或中性 `当前账号没有操作团队商机的权限，请联系管理员或切换账号。`，不暴露角色名/不接受前端自算角色授权）。
- 角色（`/v1/me.roles` 的 `sales`/`admin`）：仅用于说明文案/入口提示（如 admin 提示去平台管理台确认客户重复），**不作为前端授权判据**；可见性、过期、权限、可执行动作以平台字段/响应为准；桌面不调用 `/api/v1/radar/admin/*`（沿用 P1 口径）；管理员合并不进桌面 UI。

### C.3 错误/空态/反馈渠道（浅色可读、常驻手动关闭、无原生弹窗、唯一渠道 `shared/feedback`）

- 渠道规则完全沿用 P1 §9.2 与 `DESIGN.md` 四渠道：
  - 进行中 → `StatusSlot` 固定槽位（高度恒定，不顶布局）；
  - 瞬时成功 → `NoticeToast`（3–6s 自动消失，可带一个动作）；
  - 决策/确认/冲突/归档/错误/空态失败 → `DecisionCard`/`ConfirmModal`（常驻到用户点明确按钮，不自动消失）；
  - 明细/诊断 → `PayloadDialog`（摘要+详情，不铺裸 JSON）。
- 浅色/深色可读性：只用 `--fb-*`/`--bw-*` 语义令牌，不硬编码浅色值；实现验收两主题截图/对比度检查（错误文本与底色对比度达标）；同一句提示不跨两个渠道出现。
- 无系统原生弹窗：不调用 `alert/confirm/showMessageBox`；所有确认走 APP 内 `ConfirmModal`（`radar-forms.tsx:88`），Esc/点遮罩/× 可关、焦点返回触发按钮。
- 错误常驻并手动关闭：所有失败/冲突/权限/归档拒绝卡都带 `关闭`/`取消`/主动作；写失败保留输入与草稿，不顶掉正文/缓存/已加载列表。
- 空态遵循证据规则三态：**缺失**（旧服务端/接口未提供）不写「没有」结论；**空**（平台成功返回空）才显示空态；**未加载/加载中/离线/失败**不显示空态结论；时间线/联系人/报价/投标文件/客户列表分别区分「未加载 / 接口未提供 / 成功空 / 读取失败」。
- CRM 文案建议（新文案仍走同一 `shared/feedback` 组件，不新造渠道）：

| 场景 | 标题/正文（常驻卡或空态） | 动作 |
|---|---|---|
| 客户加载失败 | `客户读取失败：{describeFailure 原因}`；保留已加载内容 | `重试` / `关闭` |
| 客户空态 | `还没有客户`；小字 `客户由平台按公告采购人归并生成；疑似重复由管理员确认。` | `刷新` |
| 机会空态 | `还没有机会`；小字 `机会来自平台同步；可在「公告」查看公告，或手动录入本机商机。` | `查看公告` / `刷新` |
| 疑似重复标签 | 只读标签 `疑似重复 · 待管理员确认`，title `由管理员在平台确认后再合并` | 无动作 |
| 阶段冲突 409 | 复用 P1 冲突卡结构：标题 `这条商机已被其他人更新`；摘要 `最新版本 r{rev} · 阶段 {阶段中文} · 客户 {客户名} · 认领：{P1 fallback} · 更新于 {MM-DD HH:mm}`；正文 `你的操作没有提交，输入和草稿已保留。` | `刷新最新` / `取消` |
| 归档写拒绝 | 复用 P1 归档卡：标题 `这条商机已归档`；正文 `归档后仅支持结果回填、追加批注、提交反馈与导出；{动作中文}没有提交。` | `知道了` / `返回列表` |
| 机会详情加载失败 | `机会读取失败：{原因}`；保留已显示内容 | `重试` / `关闭` |
| 联系人保存失败/409 | `联系人保存失败：{原因}` / 复用 P1 冲突卡结构；保留表单 | `重试` / `关闭` |
| 报价/投标文件接口未提供 | 中性行 `平台尚未提供报价/投标文件接口`（不是空态「暂无」） | 无/`刷新` |
| 阶段非法/不允许 | `这次阶段变更没有提交：{服务端可读原因或中性原因}`；保留当前阶段/选择 | `关闭` |
| 离线 | 固定 `离线 · 当前显示本次会话已加载内容`；写禁用 title `当前离线，联网后才能提交` | `重试` |

### C.4 导入/项目归属衔接（targetTenderId / opportunityId）

- **`targetTenderId` 语义不变**：`project.json.source.targetTenderId` 唯一判重键、`source.accountId` 账号归属、`source.snapshot` 精确形状、旧 local 项目认领、打开已有项目零网络全部按 P1 §8 执行。
- **`opportunityId` 只加不改（假设待平台契约）**：`ProjectSource` additive `opportunityId?: string`；`normalizeSource`/sourceTag round-trip 保留；旧项目无该字段按缺失处理、不重写、不编造；判重仍只看 `targetTenderId`；打开项目仍零 radar 网络；`source.snapshot` 不变、不存阶段/归档动态状态。
- **从机会详情导入标书**：多公告机会必须让用户选具体公告（或平台返回的 `primaryTenderId` 唯一时直接用它并显示公告标题供确认），`targetTenderId` 用真实公告 id，不合成 opportunity id；导入后写入 `opportunityId`（若平台已提供）与现有 `snapshot`（来自 `GET /v1/tenders/:id` 公告核实响应，P1 流程不变）；本地判重仍按 `targetTenderId`，若账号已有同 `targetTenderId` 项目走 P1 冲突/打开已有逻辑，不自动新建/覆盖。
- **标书写作侧**：机会详情 `标书项目` 区块仅展示/打开本地项目与发起 P1 导入；项目列表、账号归属过滤、未归属认领入口不改语义；项目标题/采购人/截止仍显示项目自身字段，CRM 客户归并不改已有项目文件。
- **本机手动商机**：仍是本机私有层（本地桶 `manual`），不属于平台 Account/Opportunity；分享到团队仍走 P1 `share`/`POST /v1/opportunities`（名称沿用，P2 平台需保证该端点 facade 兼容，见 §D.2）；手动商机的 buyer 字符串不自动创建平台客户。

### C.5 明确不做（汇总清单，详见 §E）

- 资讯：不做归档/sweep、不落盘资讯、不做本地同步 token/delta、已读不上平台、不做收藏/素材/知识、不做新闻源管理/内嵌 webview/全文搜索/自定义时间范围/新消息通知。
- CRM：不做本地客户/联系人/机会/报价真源与合并，不做离线写队列，不做前端可见性/过期/权限/漏斗总数自算，不做暗私客户，不做前端模糊重复判定/合并，不做多公告手工合并/拆分 UI，不做本地联系人自动上传/合并，不做假台账/假漏斗/假空态，不做合同审核/知识自动联动（P3），P2 不新增本地 CRM SQLite 缓存（待 owner 确认是否以后加只读缓存）。
- 通用：不新增第五种反馈渠道，不调用系统原生弹窗，不改 P1 归档只读/冲突/权限文案结构，不在前端伪造平台字段。

---

## D. 拆表对桌面侧的影响与假设

### D.1 字段来源矩阵（P2 假设，路径待平台契约确认）

| 数据/字段 | 来源接口（假设） | 桌面用途/约束 |
|---|---|---|
| 公告事实：`id/title/kind/buyer(purchaser)/region/category/budget/deadline/summary/attachments/contentVersion/version/revision` | `GET /v1/tenders/:id`、`GET /v1/tenders`、`delta`（P1 现有）；公告层值不可变/版本化 | 公告详情/列表/导入标书/附件缓存沿用 P1；原始 buyer 永不改写；公告层字段进 P1 缓存 |
| 公告 facade 上的机会态：`opportunityId/stage/archiveState/archivedAt/archiveReason/followUpStatus/claimedBy/updatedAt` | `/v1/tenders/:id` 及列表/delta additive（facade 映射机会）；P1 字段不消失 | P1 缓存/写回/冲突处理继续工作；新增字段 additive，缺失不报错、不显示 0/空假值；`followUpStatus` 仅兼容映射 |
| 机会：`opportunityId/stage/archiveState/archivedAt/archiveReason/claimedBy/ownerName?/accountId/primaryTenderId?/tenderIds?/revision/updatedAt/deadline?/counts?` | 假设 `GET /v1/opportunities`、`GET /v1/opportunities/:id`（路径待定）；可能由 `/v1/tenders` facade 补充 | 机会工作台/详情展示；不从前端把多条 tender 自合并成机会；不编造不存在的截止/负责人；revision 用于 If-Match/冲突，缺失走旧响应降级 |
| 机会写回包 | 假设 `PATCH /v1/opportunities/:id/stage`、结果/归档端点（或复用 P1 `/status` facade） | 消费回包 `stage/revision/archiveState/archivedAt/archiveReason` 与（若有）受影响 `tenderRevisions`；缺失字段不崩；不把顶层合并 revision 写到所有公告 |
| 客户 Account：`accountId/displayName/unifiedSocialCreditCode?/normalizedFullName?/aliases[]/pendingDuplicate?/revision/updatedAt` | 假设 `GET /v1/accounts`、`GET /v1/accounts/:id`（路径待定） | 客户列表/详情只读展示；`pendingDuplicate` 只读标签；原始 buyer 只来自公告层；桌面不做精确匹配/模糊/合并 |
| 联系人：`contactId/accountId?/opportunityId?/name/title?/phone?/email?/canEdit?/revision/updatedAt` | 假设 `/v1/opportunities/:id/contacts` 或 `/v1/accounts/:id/contacts`（路径待定） | 展示与 P2 读写；字段缺失不显示该行；按平台脱敏原样展示；不动本机密封联系人 |
| 报价：`quoteId/opportunityId/amount/currency/status/validUntil?/note?/updatedBy?/updatedAt/revision` | 假设 `/v1/opportunities/:id/quotes`（P2 契约待定） | 只读展示 + 条件写；过期/有效性只认平台字段，不前端算；无接口时中性占位 |
| 投标/投标文件：`bidId/opportunityId/tenderId?/submittedAt?/result?/files[]/links` | 假设 `/v1/opportunities/:id/bids`、文件接口（P2 契约待定） | 投标记录展示；标书项目本地链接按 `targetTenderId/opportunityId` 查找；不自动上传本地文件 |
| 活动时间线：事件数组 `{id,kind,occurredAt,title,detail?,actor?,actorName?,payload?,edited?,status?}` | 假设 `GET /v1/opportunities/:id/timeline`；P1 `/v1/tenders/:id/timeline` 继续可用 | 服务端排序、未知 kind 降级、事件 id 原样；软删批注 `payload.deleted` 显示已删除；多公告来源标签按平台 payload |
| 阶段漏斗计数：`countsByStage:{lead,following,...}` | 假设机会列表响应的 counts 或统计接口（待定） | 有平台计数才显示为 `平台统计`；无则只显示 `已加载` 或隐藏，不前端凑总数 |
| 本地已读：`newsRead` | 本机账号桶（本稿提案，不走平台） | 见 §A.5；与 CRM 无耦合 |

### D.2 Facade 与跨层假设（实现前必须确认/写测试反例）

- **对直接拆表的立场**：桌面支持平台直接拆表（公告层 + 机会层），不要求先在 `radar_tender` 加 `stage` 再二次拆；桌面只依赖契约/facade 不变式，不依赖旧表结构。前提是 P2 契约一次性明确机会/客户/联系人等读写接口、facade 字段与能力信号；否则桌面会停在「公告行 1:1 展示」的过渡态，无法交付多公告机会工作台。

1. **facade 永远可用**：`/v1/tenders/:id` 及 P1 所有子路径（timeline/document/attachments/annotations/claim/status/analyses/feedback/export/uploads/opportunities）继续按 P1 契约工作（映射主机会或其公告）；`project.json.source.targetTenderId` 语义与判重不变；`opportunityId`/`stage` 仅 additive。旧客户端 0.1.7 与 P1 桌面不因拆表改变请求/响应形状。
2. **阶段单向同步**：stage 写入由平台唯一落库并同步 `status/follow_up_status`；桌面 P2 只写 stage（新接口/facade 由平台裁决），不双写 `status` 与 `stage`；legacy 旧服务端才沿用 P1 `status` 写。旧 status facade 反向映射按契约 §2.7（`won→won`、`lost→lost`、`following→following`、`new→lead`、`paused→following`）。
3. **机会列表/聚合接口依赖**：桌面**不在前端把公告按 `opportunityId` 分组合并**（会制造假总数/假可见性/假排序）。若平台 P2 只给 `/v1/tenders` 加 `opportunityId/stage` 而没有机会列表/详情接口：P2 桌面只能做「公告行上的阶段展示/写」的 1:1 过渡，不能交付多公告机会工作台/客户页/漏斗；该范围取舍列入 §E Q7。若平台提供机会接口，桌面机会页全部读机会接口，公告事实仍读 `/v1/tenders` facade。
4. **写并发约定**：新机会/联系人/报价/归档写接口若以新接口形式出现，沿用 P1 新接口约定（`If-Match: W/"<revision>"` 强制、`Idempotency-Key` 强制、校验顺序同 P1 §5.5 BLOCK 8、409/428 可带 `current` 不自动重放）；若平台某些实体只有自身 revision，桌面按响应字段捕获并发送，不伪造 revision；错误码未知不压成网络错误，保持可读兜底。
5. **写后缓存一致性（关键假设）**：机会层写（阶段/结果/归档/联系人等）若改变 facade 可见字段（如 `followUpStatus/stage/archiveState/revision`），平台必须满足二者之一：① 响应返回受影响的 `tenderRevisions:[{tenderId,revision}]`（类似 P1 导入响应），桌面逐 tender 回填并清 `detail_revision=NULL`；② 同步推进相关公告行 `revision`，让下一次 delta 更新 P1 缓存；否则桌面在机会写成功后对受影响公告做一次不带 `If-None-Match` 的详情刷新或标 stale，不能把旧缓存当最新。此条不在 P1 契约覆盖范围，需平台确认。
6. **错误信封复用**：P2 `/v1` 继续使用 `{error:{code,message,current?}}` 与 P1 错误码（`REVISION_CONFLICT/TENDER_ARCHIVED/TENDER_DELETED/PRECONDITION_REQUIRED/IDEMPOTENCY_CONFLICT/FORBIDDEN/...`）；opportunity 专属新码 additive；桌面 `api-client.ts` 的 `NEW_RADAR_CODES`/`errorCode`/`CODE_COPY` 需扩展而不丢失 `current`。
7. **读 403 分支范围**：P1 §3.5 的读 403 统一分支目前作用于除 `/v1/usage`、`/v1/me` 外的任意 `/v1` GET；`/v1/news`、`/v1/opportunities`、`/v1/accounts` 若返回 403 默认清 tender 缓存。若平台给资讯/CRM 单独权限/单独 403，需要 `external-service.ts` 与 renderer 共同调整豁免与局部错误态（§E C4/Q4）。
8. **拆表与旧 `POST /v1/opportunities`（P1 手动商机共享）**：P1 该端点语义是「共享本机手动商机为团队 tender」；P2 平台拆表后该端点路径保留并映射新表，桌面调用方式/白名单不变，避免 P1 手动商机共享回归。
9. **`source.snapshot` / 本地缓存**：`snapshot` 仍来自 `GET /v1/tenders/:id` 公告层；不存机会阶段/归档；P1 缓存表 `radar_tender` 继续只存公告行，`payload_json` 天然保留 additive `opportunityId/stage` 字段；桌面 P2 不把机会/客户/联系人持久化进 `radar-lifecycle.db`（无新 CRM 表）。是否加机会只读离线缓存＝owner 问题 Q6。
10. **旧服务端降级**：`/v1/me.capabilities` 仍只有 P1 四布尔时，桌面把 P2 机会/客户/阶段入口视为能力未就绪（不调用新接口、不显示空壳导航），保留 P1 公告/状态 UI；P2 能力位/字段命名待平台契约（建议新增 additive 能力位或版本字段，列 §E Q7）。

### D.3 桌面需要改哪些文件（清单，不写实现；本 PR 不改任何代码）

**连接器/契约层**
- `packages/connectors/src/tender-radar/types.ts`：`NewsListQuery.kind?`（待契约）；机会/Account/联系人/报价/投标/阶段类型与 `RadarCapabilities` additive 能力位（若 owner 批准）；Timeline 新 kind；ProjectSource 扩展只在 `apps/desktop/shared/bid-project/project-store.ts`。
- `packages/connectors/src/tender-radar/client.ts`：`listNewsPage` 补 `kind`；opportunity/account/contact/quote/bid 读写方法；保留 `listNews/getNews` 分支；错误映射新码。
- `packages/connectors/src/tender-radar/normalize.ts`：`normalizeNewsPage` 防御顶层数组（旧服务端形状不能折成空页）；机会/Account/联系人/报价/投标 normalize；timeline 新 kind/未知降级；旧字段映射辅助放桌面 model 或共享纯函数（不解析显示名）。
- `packages/connectors/src/tender-radar/mock.ts`：P2 fixtures（阶段/paused 映射、archived、机会多公告、Account 疑似重复、legacy 数组新闻等）。

**Electron 主进程**
- `apps/desktop/electron/main/tender-radar-personal-store.ts`：`AccountStoreData` additive `newsRead`、`parseAccountStore`/`emptyAccountStore`/所有 mutate 保留 `newsRead`、校验/裁剪；旧桶 `shared/privacy` 规则不变。
- `apps/desktop/electron/main/tender-radar-local-actions.ts`：新增 `radar.news.read.get/mark/unmark`（账号解析、`IDENTITY_UNCONFIRMED` 拒绝）、`personal.load` 返回保留 `newsRead`；如有机会详情本地读取缓存动作则按 Q6 决定，默认不新增本地 CRM 存储。
- `apps/desktop/electron/main/radar-capability-probe.ts`：如批准 news/CRM 能力位，解析并持久化 additive 位（保持 P1 四布尔旧行为；缺失仍 legacy）。
- `apps/desktop/electron/main/external-service-registration.ts`：`exactKeys`/action 映射表扩展（news 参数为 GET 透传；机会/联系人/报价/归档/结果写白名单与 If-Match/幂等键校验；工具 `news.list` 无参保持）；新写接口复用 P1 注入/冲突 helper。
- `apps/desktop/electron/main/external-service.ts`：`/v1/opportunities`/`/v1/accounts`/`/v1/news` 读写路径的 404/403 分支、错误信封透传、ETag/If-None-Match 边界（如平台提供）；暂不需要任何新原生弹窗。
- `apps/desktop/electron/main/radar-lifecycle-db.ts` / `radar-lifecycle-service.ts`：仅当 P1 缓存需要显式保留/索引 `opportunityId/stage` 时评估；默认 `payload_json` 透传即可，不新增 CRM 表；如机会写后回填相关 tender revision 复用现有写回填/广播路径。
- `apps/desktop/shared/bid-project/project-store.ts`、`apps/desktop/electron/main/chat-session-titles.ts`、`apps/desktop/electron/main/tender-handoff.ts`、`apps/desktop/electron/main/ipc.ts`、`apps/desktop/electron/main/bid-import.ts`：若 owner 批准 `source.opportunityId` additive，按 P1 §8 round-trip/判重不变规则扩展；导入入口支持从机会详情选择公告；旧 local 认领/打开零网络保持不变。
- `apps/desktop/electron/main/external-service-registration.ts` 工具通路（`news.list` 无参兼容；CRM 工具写如 P2 加，按 P1 §5.7 工具写 If-Match/幂等/冲突 helper）。

**渲染层（tender-radar surface）**
- `apps/desktop/agents/tender-radar/surface/index.tsx`：资讯加载拆出 `loadSettings`（错误不串额度）、分页/加载更多/详情/已读状态、切账号 epoch、P2 二级导航与页面切换、机会/客户读取与写流程接入、能力门控。
- `apps/desktop/agents/tender-radar/surface/components/radar-ticker.tsx`：跑马灯保留；label 入口/未读 badge（仅已读状态可用时）、空/加载/离线态文案区分；不改动画机制。
- `apps/desktop/agents/tender-radar/surface/components/radar-list.tsx`：P1 公告列表保留；新增机会工作台列表（或拆新组件）、阶段筛选/归档分段/平台计数摘要、机会行入口；公告行显示阶段徽标与跳转。
- `apps/desktop/agents/tender-radar/surface/components/radar-detail.tsx`：公告详情保留；时间线渲染兼容新 kind/来源公告标签；不新增第二套批注/附件；归档文案与 P1 一致。
- `apps/desktop/agents/tender-radar/surface/components/radar-forms.tsx`：阶段更改/结果回填/放弃归档/联系人/报价确认表单复用 `ConfirmModal` 骨架与 P1 校验（note trim/码点、隐私拦截仅本地联系人）；不新建原生弹窗。
- `apps/desktop/agents/tender-radar/surface/model.ts`：`Stage` 枚举/中文标签/筛选、旧 `followUpStatus→stage` 映射（paused→following 提示）、legacy 状态保留、机会/客户/漏斗展示模型、`writeConfirmCopy` 扩展与 P1 文案一致性；`STATUS_FILTER_LABELS` 仅 legacy 使用。
- `apps/desktop/agents/tender-radar/surface/api-client.ts`：新码/`current` 透传、新动作路由与错误文案、`describeFailure` 对 P2 码不落成网络错误；资讯错误文案与 `loadSettings` 分离。
- `apps/desktop/agents/tender-radar/surface/personal-store.ts`：`PersonalStoreData`/normalize 放行 `newsRead`；`newsRead` 校验与账号隔离；本地联系人逻辑保留但不混 CRM。
- 新增组件建议（实现时定名）：`components/radar-news-panel.tsx`（动态面板+详情）、`components/radar-opportunities.tsx`（机会工作台/漏斗摘要）、`components/radar-opportunity-detail.tsx`（机会详情/阶段/联系人/报价/投标/时间线）、`components/radar-accounts.tsx`（客户列表/详情）；样式并入 `radar.css`（只用现有/`feedback.css` 令牌，不硬编码浅色）。
- `apps/desktop/agents/tender-radar/surface/components/use-bid-import.ts` / `surface/bid-import.ts`：机会详情导入入口复用；不改变 P1 主进程提交点/零网络打开/账号归属规则。
- `apps/desktop/agents/tender-radar/security/roles.yaml` / `agent/tools.yaml` / `capabilities.ts`：仅当 P2 要给模型新增/扩展工具参数（如 `news.list` 参数、CRM 读工具）时同步；P2 默认 UI 先行、工具权限按平台角色不擅自放宽。

**测试/文档（实现阶段，不在本 PR）**
- 契约/normalize 测试：`packages/connectors/test/tender-radar-p1-1b-p1-3-contract.test.ts`（新增新闻 legacy 数组防御/kind/机会/账户/正常化）；
- 渲染层测试：`apps/desktop/test/tender-radar-p1-1b-p1-3-ui.test.tsx`、`radar-p1-2-read-path-archive.test.tsx` 等扩展（新闻空/错/离线/已读账号桶/legacy、阶段 paused 映射、归档只读、冲突文案、机会/客户空态、无原生弹窗）；
- 主进程测试：`apps/desktop/test/` 下账号桶 `newsRead` 持久化/账号隔离/容器重写不丢、写白名单与工具写、错误信封 `current`。
- 本稿只新增 `docs/design/radar-crm/desktop-draft.md`，不动上述任何文件。

---

## E. 明确不做清单 + 待拍板开放问题 + 与 P1 的冲突/待同步点

### E.1 明确不做清单（合并去重）

**资讯**
1. 不做归档、归档状态/页签/只读态、deadline 自动归档/sweep 复用。
2. 不把资讯列表/详情落盘（不建 SQLite/文件缓存、不写 `radar-cache`）；不做本地同步 token/delta/增量游标/后台轮询/SSE。
3. 已读不上平台、不跨账号/跨设备同步、不进 `shared`/`privacy`、不写旧本地桶；不只在内存保存已读。
4. 不做收藏/素材/进知识（以后的新实体）；不做摘要生成、AI 改写、新闻源管理/启停、内嵌 webview、全文搜索、自定义日期范围/排序切换、新消息通知或桌面推送、批量已读操作。
5. 能力/契约未确认前不发送 `kind`、不调用 `/v1/news/:id`；旧服务端不显示空壳过滤/加载更多。

**CRM**
6. 不做本地 CRM 真源/合并视图：客户/联系人/机会/阶段/结果/报价/投标文件不本地合并、不在前端归并重复客户、不做暗私客户、不做本地离线写队列。
7. 不前端自算可见性/过期/权限/可执行动作；不前端用已加载局部页凑漏斗总数/平台总数；不把 deadline 推算当归档/过期业务状态。
8. 不提供前端多公告合并/拆分 UI（机会合并由平台规则/管理台负责）；不提供客户疑似重复确认/合并 UI（仅只读标签，管理员在平台处理）。
9. 不自动上传/合并本机密封联系人；不做平台联系人脱敏逻辑二次改写。
10. 不做假台账/假漏斗/假空态；P2 不新增本地 CRM SQLite 缓存或离线写；P3 才做全局时间线页、台账页、完整漏斗页、合同审核/知识衔接。
11. 不自动上传本地标书文件到平台投标文件区；不修改 `project.json.source.targetTenderId`/`snapshot` 语义；不做跨账号项目共享。
12. 不新增壳层路由/原生弹窗/第五反馈渠道；不调用 `/api/v1/radar/admin/*`；不私改 P1 归档只读/冲突/权限文案结构。

### E.2 待 owner 拍板的开放问题（按优先级）

| # | 问题 | 建议/选项 | 阻塞什么 |
|---|---|---|---|
| Q1 | 阶段枚举是否够用？（是否需要合同/签约等额外阶段） | 建议 P2 冻结沿用 6 阶段（lead/following/bidding/submitted/won/lost）；合同/审核在 P3 作为独立流程挂接，不塞进阶段；后续如要加由平台迁移统一加 | 平台契约、桌面标签/筛选 |
| Q2 | `paused` 归属与旧字段过渡？ | 建议确认 paused 永远不是阶段：新服务端反推 `paused→following`；桌面 P2 只显示 stage、无 paused 选项/筛选；仅 P1 旧服务端降级保留旧控件并标「旧平台状态」；存量 paused 由平台迁移/映射为 following（是否要在过渡期保留可见备注待定） | 平台迁移、桌面 `model.ts`/测试、用户预期 |
| Q3 | 「主动放弃」= 归档的权限与 `archiveReason`？ | 建议新增 additive `archiveReason='abandoned'`（或确认复用 `manual` 的显示约定）；建议允许 `sales` 归档自己认领的机会（`admin` 可归档任意），归档后仍允许 owner/管理员回填 won/lost 与追加批注；需平台 P2 写权限/端点确认 | 平台归档接口、桌面确认文案/权限、P1 `archiveReason` 兼容 |
| Q4 | 资讯 `kind` 参数、legacy 能力位与 403 归属？ | 建议：①平台契约补 `kind` 参数；②`/v1/me.capabilities`（或 tenant features）additive `newsPaging` 能力位，桌面能力缺失走无参旧分支并做数组防御；③确认 `/v1/news` 读 403 是否与雷达同权限：同权限沿用 P1 整片分支，独立权限则豁免 P1 清 tender 缓存并显示资讯局部无权态 | 平台契约、桌面 legacy 判定/竞态安全、403 行为 |
| Q5 | 资讯已读状态字段/上限？ | 建议做：账号桶 additive `newsRead: Record<newsId, RFC3339>`，上限 2000 条按时间裁剪，仅 confirmed 账号；批准后需同步 P1 账号桶 schema 注释/归一化（仅 additive，不破坏 shared/privacy 禁入） | 主进程账号桶与 local actions、renderer normalize、测试 |
| Q6 | CRM 是否完全在线读取（P2 不加本地只读缓存）？ | 建议 P2 不新增 CRM SQLite 缓存/离线读；公告层沿用 P1 缓存可离线只读，机会/客户/联系人/报价/投标在线取，离线显示不可用状态与重试；若业务强需离线查看机会，另立只读缓存专项（需定义失效/账号清理） | 主进程缓存设计、离线行为 |
| Q7 | P2 范围切分与平台接口承诺？ | 建议切为：**P2-News**（A 全节）；**P2-CRM-A**（机会列表/详情/阶段/结果/归档、客户列表/详情、联系人读写、内嵌时间线、平台计数漏斗摘要、导入 opportunityId）；**P2-CRM-B（条件项）**（报价/投标文件/投标记录，待平台 API）；**P3**（全局时间线、台账、完整漏斗、合同/知识、多公告合并 UI 若需要）。请平台确认 `/v1/opportunities*`、`/v1/accounts*`、contacts、timeline、counts、quotes/bids 哪些进 P2 | 实施拆包、排期、UI 是否显示条件占位 |
| Q8 | 多公告机会导入标书的 canonical `targetTenderId` 与 `source.opportunityId`？ | 建议 `targetTenderId` 始终为真实公告 id；平台提供 `primaryTenderId` 或让用户在机会详情选择公告；批准 `ProjectSource.opportunityId` additive（只用于导航/关联，判重仍 targetTenderId） | 导入流程、project.json 归一化、判重语义 |
| Q9 | 客户/别名/统一社会信用代码的桌面写权限？ | 建议 P2 桌面只读客户与别名（客户由平台按公告归并生成；疑似重复只读展示由平台管理员确认）；销售可在机会/客户下维护联系人；不提供桌面新建客户/编辑别名/合并，除非平台 P2 明确接口与权限 | 客户页按钮、平台管理台边界 |
| Q10 | 能力/可执行动作字段与机会写回缓存一致性？ | 建议平台在机会/客户 payload 提供 `allowedActions`/`allowedTransitions`（或等价布尔，避免前端猜权限）；机会写响应提供受影响 `tenderRevisions` 或同步推进公告 `revision`，否则桌面写后强制刷新受影响公告详情；明确 P2 机会能力位/字段信号（与 P1 四布尔兼容，additive） | 桌面按钮禁用/错误预防、P1 缓存一致性、能力门控 |
| Q11 | 本机密封联系人长期去向？ | 建议 P2 保持纯本机、独立区块、不自动上传/合并；P3 再评估用户显式确认迁移到平台联系人的入口 | 联系人区块信息架构、隐私口径 |

### E.3 与 P1 既有口径的冲突/待同步点（必须在实现前对齐）

1. **C1 `kind` 参数尚未入 contract-v1**：P1 设计 §0.1#16 与 contract-v1 §3.1#17 只写 `from/to/limit/cursor`；对齐口径要加 `kind`。需平台更新契约/校验后才允许桌面发送；否则桌面只隐藏过滤，不私发。
2. **C2 `/v1/me.capabilities` 四布尔已冻结，没有 news 能力位**：P1 §0.2 表 #1 与 §3.7 依赖四布尔门控；新增 `newsPaging` 属 additive（不破坏旧四布尔），需 owner/平台确认；否则只能用「对象响应 vs 数组响应」防御探测，风险是旧服务端若对参数报错而非忽略参数。**先确认旧服务端行为与能力位。**
3. **C3 P1 账号桶 schema 冻结为 `manual/overlays/annotationDrafts`**：P1 §2.3/§10.2 #48 明确账号桶不含 `shared/privacy`、字段白名单归一化；新增 `newsRead` 是 additive 用户数据字段，需要同步修改 `AccountStoreData`/`parseAccountStore`/`personal.load` 归一化与 P1 文档口径（仍是账号桶本地数据，不违反 shared/privacy 禁入）。
4. **C4 P1 读 403 统一整片收回覆盖所有 `/v1` GET（除 usage/me）**：`external-service.ts` 现状对 `/v1/news`、未来 `/v1/opportunities`/`/v1/accounts` 读 403 也会清当前账号全部 tender 缓存/附件索引字节并置 forbidden（P1 §3.5）。若资讯/CRM 与雷达共用权限则一致；若平台分权限或某端点 403 只表示单模块无权，需要明确豁免范围并改桌面分支（不能误清 tender 缓存）。
5. **C5 P1 `archiveReason` 枚举冻结 `deadline_passed|manual`**，归档写矩阵只允许 `won/lost` 结果回填（owner/管理员），认领/状态推进/新分析禁止；「主动放弃=归档」需要平台新增/确认销售归档写入口（P1 桌面未调用归档端点）与是否新增 `abandoned` reason，或至少明确 `manual` 下的显示文案；否则桌面无合法写入口表达「放弃」。
6. **C6 P1 状态 UI/文案/测试仍含 `paused` 与「推进状态」**：P1 §4.3/§5.6/§9.3 使用状态词与 paused 选项；P2 要求团队机会界面单一套 stage、paused 消失，归档横幅/确认文案里的「状态」是否统一改「阶段」需要 owner 决定全局文案替换（本稿默认复用 P1 原句不改字，以免文案/测试漂移）。
7. **C7 机会写回与 P1 缓存联动未在 P1 契约定义**：P1 写回包是 tender 级全集；P2 机会级写（stage/结果/归档）若改变 facade 公告字段，必须由平台返回受影响 `tenderRevisions` 或推进公告 `revision`，否则桌面 P1 缓存会短暂显示旧状态；需平台 P2 契约补明确规则。
8. **C8 P1 明确「不做资讯 UI 改动」**：P1 §1.2/§0.1#16 写「不改资讯 UI（仅共享传输错误链升级）」「P1 不新增资讯 UI」；本稿的资讯参数化/面板/详情/已读属 **P2-News 新范围**（不推翻 P1 对 P1 范围的结论，但实施时需在 P1 文档/新 P2 文档标注扩展，避免测试断言「P1 不动 news」与 P2 改动冲突）。
