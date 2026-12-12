# 桌面端 ↔ 平台接线梳理 + 设置页 IA（计划稿）

- 起因：owner 在真机上用新版桌面端连华为云（`http://1.94.55.61`，super admin）后提了四条。
- 状态：**只出计划**，本文件之外零改动；经架构评审与 owner 过目后才动代码。
- 基线：`main` @ `bea2563`（含 PR #91 `YueDJ/impl-cred-desktop`，平台会话层已合入）。以下 `文件:行` 都在这个基线上，第三个人可以逐条复核。

---

## 0. 结论

**根因不是「平台没接上」，而是「接了，但只接了凭据，没接配置真源」。**

平台会话层（登录、平台票、bootstrap、112/401 降级、设备 ID、旧连接闸门）已经全部实现且在 main 里（`apps/desktop/electron/main/platform-session.ts`，976 行）。问题出在**数据面**：每一个面仍然自己去读"登录之前的本地配置"，而且**每个面读的不是同一份**：

| 读的东西 | 谁在读 | 结果 |
| --- | --- | --- |
| `settings.rag.baseUrl`（默认 `http://127.0.0.1:9380`）+ keyring 里的旧 Key | 账号抽屉「平台连接」、知识库探活、企业知识问答的数据集列表 | 显示/探的是本地地址，与已登录的平台无关 |
| 平台会话（`platformStatus()`） | 设置 → 知识库顶部的「平台下发」区 | 这块是对的，于是同一页里出现两套说法 |
| `external-services/tender-radar.json` 的 `baseUrl` | 招标雷达请求（**票被换成平台票，地址仍用旧文件里的**） | 票对了、地址错了，看起来像"平台 401" |
| OS 主体（`getLocalSubject()`） | 抽屉顶部的姓名与角色 | 永远是本机账号，不是平台账号 |

一句话：**平台票只覆盖了「凭证」，没有覆盖「地址 / 身份 / 数据集清单」这三样**。所以 owner 看到的四条不是四个 bug，是同一个半迁移模式的四个投影。

**最容易被低估的一项**：招标雷达那条——`platformTicket()` 已经把平台票带上了，但 `baseUrl` 仍然优先取旧配置文件里的地址（`external-service.ts:341`）。它不会报"未配置"，会打到旧地址上失败，然后在界面上表现为"改 live 也不行"，很容易被误判成平台侧鉴权问题。这个"票换了、地址没换"的模式还会在知识库、更新源等处重演，收口时应该按"**配置真源单点**"来做，而不是逐条修。

---

## 1. 接线现状盘点

### 1.1 每个"应该由平台提供数据"的面

| 面 | 现在这份数据从哪来 | 走平台会话？ | 缺口（`文件:行`） |
| --- | --- | --- | --- |
| 企业知识问答 · 数据集下拉与默认库 | `api.listRagDatasets()` → `sparkii:listRagDatasets` → `probeRag` → `probeKnowledgeConnection` | **否** | 消费者共有三处：问答面默认选择 `agents/knowledge-qa/surface/index.tsx:71-81`、会话工具条的选择器 `src/surface/KnowledgeDatasetPicker.tsx:17`、标书导入 `agents/bid-writing/surface/index.tsx:1155`；共用一个旧探活 `ipc.ts:126-138` → `ipc.ts:114-125`（只读 `settings.rag.baseUrl` + `rt.knowledgeToken()`，**没有平台分支**） |
| 企业知识问答 · 实际检索（`knowledge.search`） | `assertKnowledgeReady` / 检索执行时优先取平台连接 | **是** | `ipc.ts:2122-2139`、`ipc.ts:2036-2073`、`ipc.ts:2106-2108`（平台模式正常） |
| 设置 → 知识库 · 顶部「平台下发」 | `api.platformStatus()` | **是** | `src/shell/PlatformSection.tsx:40-46,111-118,166-175` |
| 设置 → 知识库 · 旧表单（引擎地址/Key/测试连接） | `settings.rag` + `sparkii:testKnowledgeConnection` | **否** | 已按 `platformManaged` 隐藏：`SettingsKnowledgePane.tsx:400-410`；但探活本身仍只有旧路径（同上一行的 `ipc.ts:114-125`） |
| 账号抽屉 · 「平台连接」区 | `Shell` 的 `knowledge` prop ← `App.tsx` 读 `settings.rag` | **否** | `App.tsx:483-489`（读 `raw.rag`）、`App.tsx:981`；`packages/ui/src/patterns/Shell.tsx:370-371`（`ragAddress`/`ragConnected`）、`Shell.tsx:524-552`（整段 UI 只认 RAG 地址与"API Key 已配置"） |
| 账号抽屉 · 身份（姓名/角色） | `api.getLocalSubject()` → OS 主体 | **否** | `App.tsx:474-481`；`Shell.tsx:143` 的 `userName`/`userRole`，角色缺省还硬编码成「审核员」 |
| 招标雷达 · 请求 | `ExternalServiceHub.effectiveToken`：**票用平台票，地址用 `config.baseUrl ?? 平台地址`** | 半 | `external-service.ts:335-343`；接线在 `external-service-registry.ts:27-40` |
| 招标雷达 · 设置页显示 | `external-services/tender-radar.json` 的 `mode`/`baseUrl` | **否** | `external-service.ts:442+`（`getConfig`）、`src/shell/SettingsExternalServicesPane.tsx:65,119,198-201` |
| 雷达前缀 / 雷达独立地址 | `bootstrap.server.radar_prefix` 只被解析、从不使用；`radar_base_url` **完全没接** | **否** | `platform-session.ts:47,934`（解析）；全仓 `radarPrefix` 只有这两处（`grep -rn radarPrefix apps/desktop`） |
| 模型路由 | 平台 `policy.llm_mode` 只在测试夹具里出现，运行时未消费 | 否（本期外） | `test/platform-session.test.ts:45`；无生产读取点 |
| 账号/会话数据隔离 | `dataDir` 平铺，`dataDirFor(userId)` 是预留 | — | `apps/desktop/electron/main/paths.ts`；换号后同一份数据目录 |

### 1.2 四条现象各自对应哪一行

1. **「知识问答里看不到知识库，设置里能看到」** → 第 1 行 vs 第 3 行：问答面用 `listRagDatasets`（旧探活，无平台分支），设置页用 `platformStatus()`。两个数据源，必然不一致。
2. **「设置页平台连接还是 127.0.0.1:9380、身份还是本地账号」** → 第 5、6 行：抽屉整段 UI 从来没有接过 `platformStatus`，注释里还写着"不伪造个人登录：当前只有部署 API Key"（`Shell.tsx:535`）。
3. **「雷达拉不到；知识库页说已连接、外部服务页还是 mock；改 live 也不行」** → 第 7、8、9 行：票走了平台、地址走旧文件；“已连接”是**知识库探活**的结论（`SettingsKnowledgePane.tsx:294`），跟雷达无关；`saveConfig` 在平台模式下仍要求旧凭据且做 `/v1/me` 角色校验（`external-service.ts:436-468`、`:347`、`:457`），所以“改 live”必然失败。
4. **IA 混乱** → 见 §3：同一个概念分散在「知识库」「外部服务」「账号抽屉」三处，且三处字段来源不同。

---

## 2. 两套配置路径怎么收口

### 2.1 写入点（还在写的旧配置）

| 写入点 | 写什么 | 处置 |
| --- | --- | --- |
| `ipc.ts:4201-4216` `sparkii:saveRagSettings` | `rag.baseUrl` / 阈值 / `bindings` / 旧 Key | 保留 `bindings`（平台模式下**它就是**默认库选择，`PlatformSection` 已经在写它）；其余字段在平台模式下**拒绝写入**并给出固定文案 |
| `ipc.ts:4183-4200` `sparkii:saveKnowledgeSettings` | 同上（新形态） | 同上 |
| `SettingsExternalServicesPane.tsx:119` → `saveConfig` | 雷达 `mode/baseUrl/token` | 平台模式下**整页移除**（见 §3）；只在"未登录 + 配置文件预置"场景保留 |
| `external-service.ts:436-468` `saveConfig` | 同上，且要求旧凭据（`:457`）、做 `/v1/me` 角色校验（`:347` `assertConfigRole`） | 加平台闸门：`platformSessionExists()` 时直接返回 `PLATFORM_MANAGED`，不落盘 |

### 2.2 读取点（还在读旧配置）

- `ipc.ts:114-125` `probeKnowledgeConnection`（**关键**：加平台分支，一处修好，问答面与设置页同时对齐）
- `App.tsx:483-489`（抽屉数据源换成 `platformStatus`）
- `App.tsx:474-481`（身份：平台已登录用 `displayName/email`，未登录才用本机主体）
- `external-service.ts:341`（地址优先级：**平台会话在时，地址也必须来自平台**，旧文件地址只能作为未登录时的来源）
- `external-service.ts:442` `getConfig`（平台模式下返回 `{managed: true, baseUrl: 平台地址}`，让 UI 能显示"由平台下发"而不是 mock/live 开关）

### 2.3 「删干净」的顺序

1. 先让平台成为**唯一真源**（§5 的第 2、3 步），此时旧配置已不再生效但文件还在。
2. 再删 UI：外部服务页、知识库旧表单（后者已隐藏，只需确保平台模式下永不渲染）。
3. 最后删代码：`userToken*` 四字段已随 `bdfdc20` 删；剩下 `probeKnowledgeConnection` 的旧分支保留（未登录态仍要用），但必须**只有一条分支被走到**，由平台会话状态决定，不做"先试平台再回落本地"。
4. 旧配置文件按设计 v1.5 走 `superseded` → 30 天清理；`external-service.ts:420-434` 已有 `superseded/purgedAt` 的实现（置 `mode:'disabled'` 并抹掉旧票），需要补的是**触发点与 UI 不可见**的验证。

---

## 3. 设置页 IA

### 3.1 问题

- 「知识库」这个名字现在管的事已经不是"知识库"：它管数据集授权、每个智能体的默认库、旧连接诊断。owner 说得对。
- 「外部服务」在平台模式下没有存在意义（雷达由平台下发），但它现在是**唯一**能看出雷达地址的地方，删了会让人更看不懂——所以删除必须排在"雷达地址接进平台"之后。
- 同一件事三个说法：抽屉说「平台连接 / API Key 已配置」、知识库页说「平台下发」、外部服务页说「mock/live」。**来源说明书必须只有一种**（设计 v1.5 §9：已登录 / 未登录 / 单机试点）。

### 3.2 目标 IA

| 位置 | 现状 | 目标 | 字段来源 |
| --- | --- | --- | --- |
| 账号抽屉 → 平台连接 | RAG 地址 + API Key 徽标 | **平台身份卡**：显示名 + 邮箱 + 状态（live/degraded/expired/revoked）+ 来源三态 + 一个入口（管理/登录） | `platformStatus()` 一个来源 |
| 账号抽屉 → 顶部姓名/角色 | OS 主体 | 平台 `displayName` + `tenant`/`roles`；未登录才回落本机主体，并显示「未登录」 | `platformStatus()` / `getLocalSubject()` |
| 设置 → 模型与知识 → **「知识库」** | 引擎地址/Key/阈值/默认库/旧连接 | **改名「知识与数据」**，内容重排：① 平台下发（数据集列表 + 默认库单选 + 刷新）② 检索参数（阈值/权重，仅本地生效时显示）③ 旧连接（折叠，仅诊断） | ① `platformStatus().datasets` ② `settings.rag` ③ 只读文件状态 |
| 设置 → 模型与知识 → **「外部服务」** | 雷达 mock/live/地址/Key | **整页删除**；雷达可用性并入「知识与数据」的一条"招标雷达：由平台提供（不可用/可用）" | `platformStatus().features.tenderRadar` |
| 设置 → 运行 | runtime/skills/externalServices | 去掉 externalServices，剩 runtime/skills | — |
| 新增「部署连接（高级）」 | 无 | 折叠页，只在**未登录**或**平台不支持登录**时出现：读配置文件路径、可复制、给 IT 用；不做输入框 | 配置文件只读 |

### 3.3 明确不做

- 不做模式切换器（不出现 mock/live 开关）。
- 不在设置里出现"同步/下载/缓存"字样（磁盘上没有平台副本）。
- 不新增顶层页面；账号抽屉 + 「知识与数据」两处足够。

---

## 4. 验收（真机连华为云，逐条可判）

前提：`http://1.94.55.61`，super admin 账号，平台侧 bootstrap 已上（若 404，先看 §6 第 1 条）。

| # | 步骤 | 通过判据 |
| --- | --- | --- |
| 1 | 首启 → 登录 | 登录后账号抽屉顶部显示**平台**显示名与邮箱，不是本机账号；抽屉「平台连接」显示 `http://1.94.55.61`，不是 `127.0.0.1:9380` |
| 2 | 打开企业知识问答 | 数据集下拉里能看到平台上**该账号可见**的库（与设置 → 平台下发列出的完全一致，逐个 id 对得上） |
| 3 | 在问答里问一个只有平台库才有答案的问题 | 返回带出处（`doc_name`），且日志里请求地址是 `1.94.55.61`（抓包/诊断日志），不是 9380 |
| 4 | 打开招标雷达 | 有商机列表（`features.tenderRadar` 为真时）；诊断里雷达请求地址 = 平台地址 + 平台下发的前缀，不是旧配置里的地址 |
| 5 | 设置 → 知识与数据 | 只有一份"来源说明"；没有 mock/live、没有 Key 输入框；招标雷达一行显示"由平台提供" |
| 6 | 管理员撤销该设备 | 就地降级（不 reload、会话不断），抽屉显示"该设备已被注销"，点登录可回 |
| 7 | 登出 | 抽屉回未登录、显示本机身份 + 登录入口；再打开问答/雷达：入口在，内容空，**不显示任何上次的数据** |
| 8 | 未登录时打开旧配置文件存在的老机器 | 设置里不出现地址/Key 输入框，只有「由管理员配置」说明 |

### 4.1 验收脚本要补的场景

现在 `pnpm --filter @sparkii/desktop acceptance:real` 有 9 个场景（`scripts/acceptance-real/01…09`），覆盖门/撤销/版本/离线/不缓存/本地 Agent，**完全没有雷达与"身份/地址正确"**。要补：

1. `10-identity-and-address.mjs`：登录后抽屉显示平台身份与平台地址（抓 `platform-status` 事件比对，别只比文案）。
2. `11-dataset-parity.mjs`：问答面下拉的 id 集合 === `platformStatus().datasets` 的 id 集合（差一个就失败）。
3. `12-radar-wiring.mjs`：登录后进雷达，断言主进程实际请求的 origin+prefix 来自平台（用 stub 平台记录请求，不用真华为云）。
4. `13-legacy-invisible.mjs`：平台模式下设置里搜不到 `127.0.0.1:9380`、`mock`、`live` 三个字样。
5. `14-switch-account.mjs`：A 登出、B 登录 → 抽屉身份变 B、数据集变 B 的；本地项目与会话仍在（验证数据隔离没被做坏）。

---

## 5. 风险与顺序

| 步 | 做什么 | 为什么这个顺序 | 风险 |
| --- | --- | --- | --- |
| 1 | 抽屉接 `platformStatus`（身份 + 地址 + 状态 + 来源三态） | **owner 一眼就能看到变化**，也是"接线到底通没通"的最快探针；只改一处 UI，不动数据链路 | 低。唯一风险是 `degraded` 态下显示什么（按设计 v1.5：可重试，不降级） |
| 2 | `probeKnowledgeConnection` 加平台分支 | 一处修好，**三个消费者同时对齐**（问答默认库、会话工具条选择器、标书导入），而不是只修屏幕上那一处 | 中。探活现在有两套（`testRagConnection` / `testKnowledgeConnection`），要先确认哪几个入口还在被用，避免修一半 |
| 3 | 雷达地址/前缀接 bootstrap，`getConfig` 改 managed | 让"票换了、地址没换"这个模式断根；同时为删除外部服务页做准备 | 中高。需要平台确认雷达前缀与反代（§6）；单机试点的 loopback 分支要一起验 |
| 4 | 删外部服务页 + 设「知识与数据」改名 | 依赖 2、3 完成，否则删了就没地方看了 | 低（但**不能提前**） |
| 5 | 收口旧配置写入点 + superseded 可见性 | 收尾，避免旁路重新长出来 | 低 |
| 6 | 身份与数据隔离（`dataDirFor(userId)`） | 换号/多身份的地基；现在数据平铺，换号会串项目 | 高。放最后、单独评审，别塞进这次接线 |

**建议只做 1–5 这一批**；第 6 项单独立项（它改的是数据目录布局，属于迁移级改动）。

---

## 6. 需要平台侧配合（不是桌面端能解决的）

1. **华为云上 bootstrap 到底通不通**。`curl -H "Authorization: Bearer $SPK" http://1.94.55.61/api/v1/client/bootstrap` 必须返回 `code:0`。如果 404/500，那么"登录成功但什么都拿不到"是平台侧问题，桌面端再改也不会显示数据。
2. **雷达前缀与反代**：`bootstrap.server.radar_prefix` 是否是 `/v1`，华为云 nginx 是否已经把 `/v1` 反代到雷达；若雷达是独立域名，`server.radar_base_url` 是否已下发（桌面端现在**完全没消费**这个字段，见 §1.1 第 9 行）。
3. **`features.tenderRadar` 的取值**：华为云实际有没有雷达，直接决定第 4 条验收是"有列表"还是"平台未提供雷达服务"。
4. **super admin 的 dataset ACL**：`tenant.knowledge_datasets` 对 super admin 返回什么（空数组也是一个明确答案，但需要平台确认它不是"没配"）。
5. **`/v1/me` 的 `userId` 语义**：认领态已改比平台 `user.id`（`external-service-registry.ts:20`），需要平台确认 `/v1/me`、`claim.userId`、`/v1/analyses.userId` 返回的都是同一套 id。

---

## 7. 需要真机先确认的两件事（避免返工）

1. owner 看到的 `127.0.0.1:9380` 出现在**哪一屏**：账号抽屉（`Shell.tsx:524-552`）还是知识库旧表单（`SettingsKnowledgePane.tsx:406+`）。前者是"没接"，后者是"该隐藏没隐藏"，修法不同。判断方法：看那行旁边有没有"API Key 已配置/未配置"，有就是抽屉。
2. 登录后 `platformStatus().state` 到底是 `live` 还是 `degraded`。若 `degraded`，说明 bootstrap 没拿到（§6 第 1 条），四条症状里有三条是它的下游，先解决平台侧再谈接线。

---

## 8. 与既有文档的关系

- 凭据/票/不缓存的实现口径见 `SparkiiRAG` 分支 `docs/desktop-login-contract-v1` 的 `docs/design/desktop-login/backend-desktop-side.md`（本计划不重复）。
- 本文只补那份文档没覆盖的一层：**平台会话已经存在，但数据面没有消费它**。
