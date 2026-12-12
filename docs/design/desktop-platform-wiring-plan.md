# 桌面端 ↔ 平台接线梳理 + 设置页 IA（计划稿 v8）

- 起因：owner 在真机上用新版桌面端连华为云（`http://1.94.55.61`，super admin）后提了四条。
- 状态：**只出计划**，本文件之外零改动；经架构评审与 owner 过目后才动代码。
- 基线与修订：
  - v1：`main` @ `bea2563`，提交 `a465cc8`。
  - **v2**：按架构评审四条阻断（B1–B4）与五个漏面重写；并补入一轮真机实测（§0.1）。评审逐条核过 30 处引用、26 处对得上，4 处行号已按实测修正。
  - **v3**：supersede 改幂等重试（§2.4）、rag-cache 转出单独立项、§6 分三组。
  - **v8（本稿）**：权限模型按契约 PR #30（`bf381b39`）更正——`/v1/*` 除 `/me` 外还有 `requireRadarAccess`（`caps.CanRead` = 管理员或有 `radar_member` 行）；**403 文案统一「无权限」、禁止写角色名**；验收 13/14 改成两种账号分开验。
  - v7：评审最终结论——P1 旧地址优先（`:341`）开工前入清单、P2 settings 串行化写入口前置、P3 回滚态定义修正、P4 单机试点字段 0 命中改条件项；另两处小修（直接改写 `external-service.test.ts:180-189`、13/14 的语义需真机确认）。
  - v6：C7 按平台实测语义写准 —— `tenant.update` 才 403（渲染「需要管理员权限」），`share`/`upload` 非授权账号也 200（不写权限分支）；配额/审计不进本期。
  - v5：第二轮评审——B1 补 `:582`/`:670` 的 disabled 硬失败、B3 补 `managedSince` 的删点与触发点③预算、C6 改准地址构造措辞、C7 删两条客户端越权路径、C8 补来源三态的实现步骤。
  - v4：平台四问答完——`radar_base_url` 不实现不下发、`api_prefix` 固定 `/api/v1`、`user.id` 单一来源、现网只有 1 个演示库；§6 第一组清空。
- 行号都在 `bea2563` 上复核过；标「实测」的来自真机运行（§0.1），其余是读码。

---

## 0. 结论

> 平台四问已于 2026-12-13 全部答完（契约 PR #28 → main `3d6b617fc`）：`radar_base_url` 不实现不下发、`api_prefix` 恒为 `/api/v1`、`user.id` 单一来源、现网只有 1 个演示库。本稿把四处依赖清空（见 §6）。

**根因（保留，v1 的判断成立）**：平台会话层已经接上了，但**平台票只覆盖了「凭证」这一个维度，没有覆盖「地址 / 身份 / 数据集清单 / 工具入口」**。每个面仍然各读各的登录前本地配置，所以 owner 看到的是同一个半迁移模式的四个投影。

**但 v1 把雷达那条的机制判反了，本稿更正（B1）**：雷达的问题**不是"票换了、地址没换"，而是"票压根没发出去"**。

- `external-service.ts:337` 的早退（`mode === 'disabled' || legacyBlocked()`）在平台分支（`:338-343`）**之上**；
- `legacyBlocked` 的定义（`external-service-registry.ts:34-35`）= `platformSessionExists() || supersededAt`，而 `platformSessionExists()` 与 `platformTicket()` 读的是**同一个字段**（`platform-session.ts:278` vs `:283`，都是 `stored.token`）；
- 所以"有平台票"⇒"被闸门挡住"⇒ 平台分支永不执行，雷达请求带着 `token: undefined` 出去，平台回 401。`usingPlatform` 恒 `false`，于是 `platform:true` 语义、`ACCESS_DISABLED` 映射、401 会话失效序列**全部被绕过**。
- v1 的"照计划改地址优先级"对雷达**零效果**；已改写为：**先拆谓词让平台分支可达，再谈地址**。
- 单测绿是因为它手工造了一个生产不可能出现的组合：`external-service.test.ts:180-181`（`platformTicket: () => 'spk_platform'` + `legacyBlocked: () => false`）。

**最容易被低估的一项（修订）**：不是雷达的地址，而是**"平台态"在代码里有两个不等价判据**（B3）：`platformSessionExists()`（有票就算）与 `platformManaged = state ∈ {live, degraded, probing}`（`SettingsKnowledgePane.tsx:200-205`，**不含 expired/revoked**）。票在 `expired`/`revoked` 时会被清掉（`platform-session.ts:339/341`、`522/524`、`661/668`），于是**降级之后旧表单复活、旧 Key 重新可用**——这和契约 §9 的硬约束（"地址 / API Key 输入框：不出现"）正面冲突。这一条不先钉死，后面每改一处都会在"降级后"重新长出旁路。

---

## 0.1 本轮实测（真机，owner 的那份数据目录 + 华为云）

命令/证据：Playwright 启动真实 Electron 指向 `%LOCALAPPDATA%\SparkiiDesktop\data`，读 `window.sparkii.platformStatus()`、抽屉 DOM、设置页 DOM；再用 curl 打平台端点（不带凭据）。

| 项 | 实测结果 | 说明 |
| --- | --- | --- |
| `platformStatus()` | `state: live`，`baseUrl: http://1.94.55.61`，`email: sadmin@cyml.com`，`displayName: sadmin`，`tenderRadar: true`，`expiresAt: 2027-01-11`，`remembered: true` | **不是 degraded**：bootstrap 拿到了。v1 §7-2 的担心不成立 |
| 平台下发数据集 | **只有 1 个：`2aa31cacf9a04a54bc4343b490dcbf53`「Test」（1 份文档）** | 平台已答复：现网 `knowledgebase` 表就 1 行（2026-10-26 建的演示库），super admin 在 ACL 层直接放行——**是数据事实，不是过滤 bug**。桌面端接对也只显示这 1 个；“库里得有库”已另记待办 |
| 账号抽屉「平台连接」 | `http://127.0.0.1:9380`、`已连接`、`凭据 · API Key 已配置` | **owner 说的 9380 就在这里**（该 section 的 `aria-label` 就叫「平台连接」，`Shell.tsx:524`），截图 `%TEMP%/wiringprobe/drawer.png` |
| 设置 → 知识库 | 平台区正常（sadmin / 2027-01-11 / Test / 刷新 / 登出）；`rag-base-url-input` 计数 0；`legacy-connection-superseded` 提示存在；整页不含 `127.0.0.1:9380` | 旧表单确实已隐藏，9380 不可能来自这一页 |
| `settings.json` | `platform.baseUrl=http://1.94.55.61`、`platform.email=sadmin@cyml.com`、`lastLoginAt`；`rag.baseUrl` 仍是 `http://127.0.0.1:9380`；`rag.bindings` 指向 `bfb09d74…`（knowledge-qa）与 `778bb786…`（tender-radar）；**没有 `legacy.supersededAt`** | bindings 与平台下发的 `Test` 完全不相交 |
| `external-services/tender-radar.json` | `mode: live`、`baseUrl: http://1.94.55.61`、`tokenEncrypted` 有值、**`userTokenEncrypted/userTokenUserId:"YDJ"` 残留**（2026-12-11 的过期票） | 文件 mtime `2026-12-11 17:20`，**登录（12-12 10:52）没有改它** → `supersedeLegacyIfNeeded()` 没跑（见 §2.4） |
| 平台端点（无凭据 curl） | `/api/v1/system/healthz` 200；`/api/v1/client/login/public_key` 200（pem 非空）；`/api/v1/client/bootstrap` 401 平台信封；`/v1/tenders` 401 `AUTHENTICATION_REQUIRED`；`/v1/me` 同 | 路由与反代都在，雷达端点在，**不是平台没部署** |
| `rag-cache/` | 存在，含 1 个 31MB 的 docx（2026-09-09）+ `sparkiirag/` 子目录 | 打开原文的本地缓存（`ipc.ts:1885`）；与"不缓存知识正文"冲突，**已转出单独立项**（见 §6） |

---

## 1. 接线现状盘点

### 1.1 每个"应该由平台提供数据"的面

| # | 面 | 现在这份数据从哪来 | 走平台会话？ | 缺口（`文件:行`） |
| --- | --- | --- | --- | --- |
| 1 | 企业知识问答 · 数据集与默认库 | `api.listRagDatasets()` → `ipc.ts:4222` → `probeRag`（`:126-138`）→ `probeKnowledgeConnection`（`:114-122`） | **否** | 三个消费者共用：`agents/knowledge-qa/surface/index.tsx:71-81`、`src/surface/KnowledgeDatasetPicker.tsx:17`、`agents/bid-writing/surface/index.tsx:1155`。平台态下 `knowledgeToken` 被闸门挡成 null（`runtime.ts:195-199`）→ **先失败在凭据** |
| 2 | 企业知识问答 · IPC 侧检索 | `assertKnowledgeReady` 与检索执行时优先取平台连接 | **是** | `ipc.ts:2122-2145`、`2036-2073`、`2106-2109` |
| 2b | **同一条 `knowledge.search` 的 workflow 入口** | `workflow.ts:443-471`：`knowledgeBackendSettings(...)` + `rt.knowledgeToken(backend)`，**没有平台覆盖** | **否** | `workflow.ts:449`（v1 漏；评审补）→ 同一工具两条入口，一条接平台、一条不接 |
| 3 | **`sparkiionto` 后端（知识域/本体/文档）** | 直接 `rt.knowledgeToken('sparkiionto')` | **否** | `ipc.ts:2011`、`3748`、`4124`、`workflow.ts:478`；且 `ipc.ts:2126` 在平台态对非 `sparkiirag` **静默放行**（`{ok:true}`）→ 任务跑到一半才报未配置；探活 `ipc.ts:2137` 同样读旧 Key |
| 4 | 设置 → 知识库 ·「平台下发」区 | `api.platformStatus()` | **是** | `PlatformSection.tsx:40-46,111-118,166-175` |
| 4b | 设置 → 知识库 ·「招标雷达」卡 | 状态胶囊 = `connected && features.tenderRadar` | 半 | `PlatformSection.tsx:241-253`：**`已连接` 不代表真能取到商机**（实测 `tenderRadar:true` + `state:live`，雷达请求其实 401）。v1 把这句归因到 `SettingsKnowledgePane.tsx:294` 的 toast，**归错了对象** |
| 5 | 设置 → 知识库 · 旧表单 | `settings.rag` + `testKnowledgeConnection` | **否** | 隐藏判据 `SettingsKnowledgePane.tsx:198-205`（**不含 expired/revoked**，见 B3）；`testRagConnection`/`testKnowledgeConnection` 共用旧探活（`ipc.ts:4219/4222/4225`） |
| 6 | 账号抽屉 ·「平台连接」 | `Shell` 的 `knowledge` prop ← `App.tsx:483-490` 读 `raw.rag` | **否** | `Shell.tsx:370-371`、`524-552`；且 `hasApiKey` 来自 `ipc.ts:4126` 的 `rt.keyFor('sparkiirag')`，**不过来源闸门**（对比 `runtime.ts:195-199`）→ 平台态仍会显示"已连接 / API Key 已配置"（v1 漏；评审 S2） |
| 7 | 账号抽屉 · 身份 | `api.getLocalSubject()` | **否** | `App.tsx:475-482`；`Shell.tsx:144` 缺省角色「审核员」 |
| 8 | 招标雷达 · 请求 | `effectiveToken`：**`legacyBlocked` 早退后 token 为空**，平台分支不可达；**且 `:582`/`:670` 对 `mode === 'disabled'` 直接抛 `NOT_CONFIGURED`** | 名义上是、实际不是 | `external-service.ts:335-344`（B1 主因）+ `:582`、`:670`（B1 连带：supersede 的后果正是把配置文件写成 `disabled`）；接线 `external-service-registry.ts:32-41` |
| 8b | 招标雷达 · 设置页显示 | `getConfig` 读 `external-services/tender-radar.json`，**把 `disabled` 翻译成 `mock`** | **否** | `external-service.ts:396-404`，关键在 `:400` 的三元映射（B2）。v1 误引 `:442`（那是 `saveConfig` 内的 `readConfig`） |
| 9 | 雷达地址（**没有 `radar_base_url`**） | `radar_prefix` 只解析不消费；`radar_base_url` 全仓零命中 | **否** | `platform-session.ts:47,933-934`。平台已答复：该字段不实现也不下发（契约 PR #28 → main `3d6b617fc`）。**地址构造的准确说法**（C6）：scheme + host 来自 `server.base_url`（它必须是纯 origin，`validateBaseUrl` 要求 `pathname === '/'`），**路径前缀是客户端常量 `/v1`**（`validatePath` 要求 `/v1/` 开头），**不是字符串拼接 `base_url + radar_prefix`**；`radar_prefix` 只用于校验/诊断 |
| 9b | **平台接口前缀** | `api_prefix` 同样只解析，登录/bootstrap 全用硬编码 `/api/v1` | — | `platform-session.ts:933` 解析 vs `:376/:424/:549` 硬编码。**平台已答复：恒为 `/api/v1`、本期不可配置** ⇒ 三处硬编码安全，**不改**（v1 曾列为 S4，现关闭） |
| 10 | **单机试点** | `features.singleMachinePilot` 桌面端零解析 | **否** | 全仓 grep 0 命中；契约 §5/§9 把展示义务给了客户端 → §3.2 的"来源三态"第三态现在无法实现（评审 S5）。**且试点也必须是同源反代**：非同源试点本期不具线上能力。**实现步骤已补（C8）**：§5 步 5b |
| 11 | **模型路由** | 契约已定：`gateway_base_url` 空 → 回落本地手配 + 设置页一行"平台未提供模型路由" | **否** | 桌面端零消费（`llm_mode` 只出现在 `test/platform-session.test.ts:45`）。v1 标"本期外"是判错了：**这是已定的客户端义务**（评审补） |
| 12 | **更新源地址** | `settings.update.baseUrl` / `DEFAULT_UPDATE_URL` | **否** | `update/config.ts:9,63-84`：第三个未被收口的地址真源。要么接平台，要么显式写"本期不接 + 理由"（评审补） |
| 13 | 账号/会话数据隔离 | `dataDir` 平铺，`paths.ts:6` 的 `dataDirFor` **零调用点** | — | 本批次**不得引入** `dataDirFor` 调用（评审 S8） |

### 1.2 四条现象各自对到哪一行

1. **「知识问答里看不到知识库，设置里能看到」** → 第 1 行 vs 第 4 行：问答面走旧探活（无平台分支），设置页走 `platformStatus()`。**再叠一层且不可由桌面端解决**：平台现网就 1 个演示库 `Test`（§0.1，平台已确认是数据事实），所以第 1 行修好后问答里只会出现「Test」——桌面端部分按 B1–B4 修，"库里得有库"留给平台/部署侧。
2. **「设置页平台连接还是 127.0.0.1:9380、身份还是本地账号」** → 第 6、7 行，实测已复现：抽屉整段只认 `settings.rag` 与 `hasApiKey`，身份走 OS 主体。
3. **「雷达拉不到；知识库页说已连接、外部服务页还是 mock；改 live 也不行」** → 拆成三件事：拉不到 = 第 8 行（票没发出去）；"已连接" = 第 4b 行（胶囊只看开关）；"还是 mock / 改 live 也不行" = 第 8b 行（`disabled→mock` 映射）+ `saveConfig` 仍要求旧凭据并做 `/v1/me` 角色校验（`:457`、`:347`）。
4. **IA 混乱** → §3。

---

## 2. 两套配置路径怎么收口

### 2.0 先把谓词拆开（这是 B1/B3 的共同根，必须先做）

现在"平台态"没有唯一定义，至少有三种用法混在一起。本稿钉死三个具名谓词，实现时只许用它们，不许再出现第四种判断：

| 谓词 | 语义 | 现有代码 |
| --- | --- | --- |
| `managedByPlatform()` | **票未清即托管**（含 `expired`/`revoked`）。决定"界面给不给手填入口" | 替掉 `SettingsKnowledgePane.tsx:200-205` 的 `state ∈ {live,degraded,probing}` |
| `legacyKeyBlocked()` | 旧 Key 取不出来。= `platformSessionExists() \|\| supersededAt` | `runtime.ts:195-199`（保留语义） |
| `platformRoute()` | `/v1/*` 可用：有票即可（scheme+host 来自 `server.base_url`，**路径是客户端常量 `/v1`**；不看 `radar_base_url`）。决定"请求带不带平台票" | 新建；`effectiveToken` 先判它再判旧闸门 |

配套两条硬规则：

1. **托管 ≠ 可登录**。「是否托管」与「能否重试/重登」是两个维度：托管态永不渲染手填地址/Key，只渲染来源说明 + 状态 + 登录入口。
2. **票在 `expired`/`revoked` 时会被清掉**（`platform-session.ts:339/341`、`522/524`、`661/668`），所以 `managedByPlatform()` 不能实现成"有票"——必须**持久化一个 `managedSince` 标记**。它的写/删点必须对称（B3 洞 1），否则"只有写没有删"会变成永久旁路闸门：
   - **写**：登录拿到票、票已落地之后立即写（**不依赖 bootstrap**）；
   - **删**：只两种情形——① 用户显式「退出登录」且确认「同时清除平台托管」；② 数据显示损坏需重来（由代码路径显式清除并留审计）。`expired`/`revoked`/`degraded`/网络失败**一律不清**（否则降级一发生就把托管态丢了）；
   - **回滚**：登录在票落地之前失败 → 不写；写了之后后续步骤失败 → 回滚**也不删** `managedSince`（P3 修正：`rollbackLogin` 在 `platform-session.ts:519-526` 确实会把票删掉，所以此时的状态是 `managedSince=1 + 无票 + supersededAt=0`。这个状态必须显式定义：
     - UI：仍视为托管（不出现手填地址/Key），显示"登入已失效，请重新登录"；
     - 旧 Key：**不允许复活** ⇒ `legacyKeyBlocked()` 必须包含 `managedByPlatform()`，否则这个状态下三个谓词全是 false，旧 Key 直接可用（这就是 v6 里写错的那个理由的后果）；
     - 只有用户显式登出并确认"清除平台托管"才回到未登录态。
   - **不得静默吞错**：现在 `platform-session.ts:471-479` 的登录配置写入是 `.catch(() => undefined)`；`managedSince` 的写必须可观测（日志 + error-store，失败时 UI 能显示"登录状态无法保存"）。
   - 审计：写/删各一条（`platform_managed_set` / `platform_managed_cleared`），验收时可直接查。
3. **降级不等于解除托管**：`expired`/`revoked` 时界面换的是"状态 + 重新登录入口"，不是"换回手填"。

### 2.1 写入点（还在写的旧配置）

| 写入点 | 写什么 | 处置 |
| --- | --- | --- |
| `ipc.ts:4201-4216` `sparkii:saveRagSettings` | `baseUrl` + `apiKey` + `bindings` **同一通道** | **字段级**闸门（评审漏面 5）：`managedByPlatform()` 时拒 `baseUrl`/`apiKey`，**必须继续允许 `bindings`**（平台下发不含默认库，契约把它留给本地）；整条拒绝会直接打断默认库单选 |
| `ipc.ts:4183-4199` `sparkii:saveKnowledgeSettings` | 同上（新形态） | 同上，两处同改；`apiKey` 的另一半在 `rt.setKey`/`rt.setKnowledgeToken`，别只挡前半 |
| `SettingsExternalServicesPane.tsx:119` → `saveConfig` | 雷达 `mode/baseUrl/token` | 托管态整页移除（§3），并且 `saveConfig` 本身要加闸门（`:436-468`） |
| `external-service.ts:436-468` `saveConfig` | 同上，`:457` 要求旧凭据、`:347` 做 `/v1/me` 角色校验 | 托管态直接返回 `PLATFORM_MANAGED`，不落盘（这也是"改 live 也不行"的第二个机制） |

### 2.2 读取点

- `ipc.ts:114-122` `probeKnowledgeConnection`（一处修好，第 1、5 行同时对齐）
- `workflow.ts:443-471`（第 2b 行：与 IPC 入口共用同一份"平台覆盖"逻辑，不许各写一份）
- `ipc.ts:2011/3748/4124/workflow.ts:478`（第 3 行：`sparkiionto` 要么接平台，要么在托管态**明确失败**而不是 `:2126` 静默放行）
- `App.tsx:483-490` + `Shell.tsx:370-371,524-552`（抽屉数据源换 `platformStatus`）
- `App.tsx:475-482`（身份：托管态用 `displayName/email`，未登录才用本机主体）
- `external-service.ts:335-344`（B1：先 `platformRoute()`，再旧闸门）
- `external-service.ts:341`（**P1，开工前必须落进清单**：`config.baseUrl ?? platformBaseUrl()` 是**旧文件地址优先于平台地址**。owner 这台机器的 `tender-radar.json` 恰好已经是 `http://1.94.55.61`，所以"只改谓词不改 :341"会让全部验收绿，而**任何文件里还是旧 host 的机器会原样复发**。平台态下 `baseUrl` 一律取 `platformBaseUrl()`，`??` 反向）
- `external-service.ts:582` 与 `:670`（B1 连带：`mode === 'disabled'` 现在直接抛 `NOT_CONFIGURED`，而 supersede 的副作用正是写 `disabled` ⇒ 平台态必须视为"平台接管"而不是失败：仅当 `!authenticated.platform` 时才硬失败）
- `external-service.ts:84` + `external-service-registry.ts:18`（C7：`desktopUser` 是**死选项**，除声明与测试外零读取点 ⇒ 连同 `userInfo()` 依赖一起删）
- `external-service-registration.ts:292-300`（C7：客户端用 `/v1/me` 的 `roles` 做 `ROLE_DENIED` 预判，契约 §4 明令禁止 ⇒ **删掉预判**，以服务端为准）。**权限模型更正（契约 PR #30 → main `bf381b39`；#29 里“不存在 403”那句是错的）**：`/v1/*` 在身份之后还有**第二道闸** `requireRadarAccess`（`internal/radar/desktop/auth.go:78`，已核代码），要求 `caps.CanRead`；`CanRead` 只在**管理员**或**存在 `radar_member` 行**（哪怕四个 flag 均 false）时为真。按账号三种：

  | 账号 | `/v1/uploads`、`/v1/opportunities` | `/v1/config/tenant` |
  | --- | --- | --- |
  | 无 `radar_member` 且非管理员 | **403 `FORBIDDEN`**（整片 `/v1/*`，仅 `/me` 例外） | 403（同一个闸先撞） |
  | 有 `radar_member` 的普通销售 | 200 | **403**（handler 判 `CanConfigure`） |
  | 管理员 / 超管 | 200 | 200 |

  ⇒ 客户端分支只能写成：**403 统一渲染「无权限」**，**禁止写「需要管理员权限」**——雷达信封只有一个枚举位 `FORBIDDEN`，客户端无法区分"不在雷达里"与"不是管理员"，写具体角色会变成永远处理不掉的提示。`share`/`upload` 仍**不写专门的 403 支路**（挂同一个"无权限"兜底即可）：对无 `radar_member` 的账号它们会 403，对有 `radar_member` 的销售是 200。
  - 因此：删预判**不是降级安全性**，是去掉一条客户端自己编的假限制（"有雷达资格的人都能录商机、都能传附件"是产品意图，本期不新增 capability）。
- `external-service.ts:396-404`（B2：**删掉 `:400` 的 `disabled→mock` 映射**，改为 `managed/source` 字段；两个消费者都要改：`SettingsExternalServicesPane.tsx` 与雷达 surface 的 `api-client.ts:170`）
- `ipc.ts:4126`（S2：`hasApiKey` 在托管态不参与渲染，或改走 `runtime.ts:195-199` 的闸门）

### 2.3 删干净的顺序（v2 修正）

评审的判断我采纳：**B1（票可达 + origin 审计）→ 地址/前缀接 bootstrap → 再删外部服务页**。删页必须最后，因为在此之前它是唯一能看到雷达连的哪儿的地方。

---

### 2.4 旧连接 `superseded` 的幂等重试（实现要求，已定）

现状：`supersedeLegacyIfNeeded()` 只在登录成功且 `bootstrap === 'ok'` 时执行一次（`platform-session.ts:492`），**不重试**。实测 owner 这台机器上它从未执行（§0.1）。后果是安全边界漏掉一牢：`legacyKeyBlocked()` 只剩 `platformSessionExists()` 这一半，降级/登出后旧 Key 复活，且 30 天清理永远不会开始计时。

**改成幂等重试**，三个触发点各尝试一次：① 登录成功后 ② 每次启动 ③ bootstrap 从非 `ok` 转 `ok` 时。规则：

- 成功才写 `legacy.supersededAt`（写入仍是一次原子 settings 写，后面同样跟着 `disableLegacyServices` + 清内存引用）；
- 失败**只记日志、不影响启动**，也不回滚登录（与现在“登录失败就回滚”的语义拉开：迁移是副作用，不是登录前提）；
- 幂等：已有 `supersededAt` 直接返回；**注意 B3 洞 2**——不能写成"本次进程只试一次"，那会把触发点③永久挡掉。正确写法：**每个触发点各一次预算**（登录一次、启动一次、每次 bootstrap 非 `ok` → `ok` 的**转换**各一次），这样"离线启动、后来网络恢复"也会补做一次；
- 写入后 `legacyKeyBlocked()` 就不依赖“有票”也能成立，这是 §2.0 幂等闸门能收住的前提。

---

## 3. 设置页 IA

### 3.1 问题

「知识库」这个名字已不覆盖它管的事（数据集授权 + 默认库 + 旧连接诊断）；「外部服务」在托管态没有存在意义；同一件事三处三种说法（抽屉"API Key 已配置"、知识库页"平台下发"、外部服务页"mock/live"）。来源说明必须只有一种。

### 3.2 目标 IA（v2 修正 B4）

| 位置 | 现状 | 目标 | 字段来源 |
| --- | --- | --- | --- |
| 账号抽屉 → 平台连接 | RAG 地址 + API Key 徽标 | 平台身份卡：显示名 + 邮箱 + 状态 + 来源三态 + 一个入口 | `platformStatus()`（**不再读 `settings.rag`、不再显示 `hasApiKey`**） |
| 账号抽屉 → 顶部姓名/角色 | OS 主体 | 托管态用平台身份；未登录才用本机主体并标「未登录」 | `platformStatus()` / `getLocalSubject()` |
| 设置 → 模型与知识 → **「知识与数据」**（由「知识库」改名） | 引擎地址/Key/阈值/默认库/旧连接 | ① 平台下发（数据集 + 默认库单选 + 刷新）② 检索参数（仅未托管时显示）③ **旧连接只留存在性提示**：一句「检测到登录前的旧配置，已停用（迁移于 YYYY-MM-DD）」，**不渲染地址、不渲染 Key 状态**；地址/Key 细节只进 `sparkii:diagnostics` 导出。**来源说明：已登录 / 未登录两态先上；单机试点第三态等平台答复（P4）后才加**，与抽屉共用同一份文案 | ① `platformStatus().datasets` ② `settings.rag` ③ `legacy.supersededAt` 一个时间戳 |
| 设置 → 模型与知识 →「外部服务」 | 雷达 mock/live/地址/Key | **整页删除**（顺序见 §2.3） | — |
| 「招标雷达」卡（在知识与数据里） | 胶囊 = `connected && features.tenderRadar` | 判据改成"平台已开启 + 最近一次真实请求结果"两级：`平台已开启` / `可用` / `最近失败（可重试）` | `platformStatus()` + 雷达 surface 最近一次错误码 |
| 设置 → 运行 | runtime / skills / externalServices | 去掉 `externalServices` | — |
| 新增「部署连接（高级）」 | 无 | 折叠页，仅未登录或平台不支持登录时出现；只读配置文件路径 + 可复制；不做输入框 | 配置文件只读 |
| 模型路由一行 | 无 | 契约已定：`gateway_base_url` 空时显示「平台未提供模型路由，使用本机配置」 | `platformStatus()`（需新增字段） |

### 3.3 明确不做

- 不做模式切换器（不出现 mock/live）。
- 不出现"同步/下载/缓存"字样。
- 不新增顶层页面。
- **本批次不引入 `dataDirFor` 调用**（评审 S8）。

---

## 4. 验收（真机连华为云，逐条可判）

前提：`http://1.94.55.61`，super admin（`sadmin@cyml.com`）。平台端点实测可用（§0.1）。

| # | 步骤 | 通过判据 |
| --- | --- | --- |
| 1 | 登录后看账号抽屉 | 显示平台显示名/邮箱与 `http://1.94.55.61`；**整页搜不到 `127.0.0.1:9380`**、搜不到「API Key 已配置」 |
| 2 | 打开企业知识问答 | 数据集下拉的 id 集合 === `platformStatus().datasets` 的 id 集合（**现在两边都只有「Test」一个是正确结果**；平台将来添库时自动跟随） |
| 3 | 问一个只有平台库才有答案的问题 | 返回带出处；主进程请求 origin+prefix 可从诊断里看到（见 §4.1 前置） |
| 4 | 打开招标雷达 | **请求头带 `Authorization: Bearer spk_…`**（这是 B1 的判据，不是"地址对不对"）；有商机列表时 `features.tenderRadar` 为真 |
| 5 | 设置 → 知识与数据 | 只有一套来源说明；无 mock/live、无 Key 输入框、无地址输入框；旧连接只有一句存在性提示 |
| 6 | 管理员撤销该设备 | 就地降级、不 reload、会话不断；**抽屉与设置仍显示"已被注销"、仍不出现手填地址/Key**（B3 的判据） |
| 7 | 登出 | 抽屉回"未登录 + 本机身份"；问答/雷达入口在、内容空；**旧连接不被静默使用**（第 5 条的提示仍显示"已停用"或已清理） |
| 8 | 未登录 + 旧配置文件存在 | 设置里只有「由管理员配置」说明，没有地址/Key 输入框 |
| 9 | 登录时故意让 bootstrap 失败（或旧机器直接升级），然后重启 | 启动后 `settings.json` 出现 `legacy.supersededAt`，`external-services/*.json` 变 `disabled`（§2.4 的三个触发点至少有一个生效）；再重启一次不重复写；**先在离线状态启动、再恢复网络**（触发点③）也要补做（B3 洞 2 的回归锁） |
| 10 | `supersededAt` 已写、雷达配置为 `disabled` 时打开雷达 | 仍能拿到商机（证明 `:582/:670` 的 disabled 硬失败已在平台态下让位；B1 连带的判据） |
| 11 | 登录 → 管理员撤销 → 重启 | 重启后 `managedSince` 仍在，设置里仍不出现手填地址/Key；只有用户显式登出并确认“清除平台托管”后才出现 |
| 12 | 用 stub 平台下发 `features.singleMachinePilot=true` | 来源说明出现第三态“单机试点”，登录页底部有那行弱提示；网络失败时多一句“本机平台服务可能未启动”（C8 的验收） |
| 13 | **用无 `radar_member` 且非管理员的账号**做 `tenant.update` | 拿到雷达信封 403 `FORBIDDEN`，文案是**权限语义且不指定角色**（「无权限」），不是“需要管理员权限”、也不是兜底句“登录失败，请重试或联系管理员” |
| 14 | **用有 `radar_member` 的普通销售账号**做 `share` / `upload`，再做 `tenant.update` | share/upload **200 成功**；tenant.update **403「无权限」**。两种账号必须分开测：只拿销售账号测会把"权限生效"误当成 bug，只拿普通用户测则验不到 200 |
| 15 | **P1**：把 `external-services/tender-radar.json` 里的 `baseUrl` 手改成 `http://127.0.0.1:8000`，保持已登录后重启 | 雷达请求的 origin **仍是平台 host**（诊断里可读）；`127.0.0.1:8000` 一次也不出现。这条防的是"本机恰好已经是对的所以验收全绿" |
| 16 | 登录后人为让 `bootstrap` 失败触发 `rollbackLogin`（票被删、`managedSince=1`） | 设置里仍不出现手填地址/Key（仍被视为托管）；旧 Key **不能**被用（`legacyKeyBlocked()` 包含 `managedByPlatform()`）；界面显示"登录已失效，请重新登录" |

### 4.1 验收脚本要补的场景

现状：`scripts/acceptance-real/01…09` 覆盖门/撤销/版本/离线/不缓存/本地 Agent，**没有雷达与"身份/地址正确"**。

**前置（评审 S1）**：审计的 `request` 事件现在只记 `{method, path, requestId}`（`external-service.ts:596`），**不含 origin**；`diagnostics()` 只回 `logs/audit/runtime/platform/knowledgeScrub`（`ipc.ts:4455-4461`）。所以"看得见请求打到哪"这件事现在做不到——**先把 `origin` 加进审计/诊断，再动地址**，否则第 4 条只能靠抓包。

要补的脚本：

1. `10-identity-and-address.mjs`：抽屉显示平台身份与平台地址；断言整页无 `127.0.0.1:9380`、无「API Key 已配置」。
2. `11-dataset-parity.mjs`：问答面下拉 id 集合 === `platformStatus().datasets`（差一个即失败）。
3. `12-radar-ticket.mjs`：用 stub 平台记录请求，断言 `/v1/*` 请求**带** `Authorization: Bearer spk_`（B1 的回归锁；不需要真华为云）。
4. `13-managed-invisible.mjs`：托管态（含 `expired`/`revoked` 两种）设置里搜不到 `127.0.0.1:9380`/`mock`/`live`/`apiKey` 字样 —— 注意这条**必须覆盖降级态**，否则 B3 会漏。
5. `14-switch-account.mjs`：A 登出、B 登录 → 身份与数据集跟着换；本地项目与会话仍在。
6. `02-revoke-relogin`/`08-revoked-tool` **不重复做**（评审 S7）：新脚本对撤销只保留差异断言——「不 reload」与「SSE ≤60s 终止事件」。

---

## 5. 风险与顺序（v2 重排）

| 步 | 做什么 | 为什么这个顺序 | 风险 / 回滚 |
| --- | --- | --- | --- |
| 0 | 审计/诊断加 `origin`（S1） | 没有它，后面每一步都只能靠抓包判断"票到没到" | 低；纯增量字段 |
| 1 | **拆谓词 + 让 `effectiveToken` 的平台分支可达（B1）**，单独一个可回滚提交 | 这是雷达唯一的真根因；先拆"票可达"，再谈"地址正确"，否则出问题分不清是票、前缀还是反代 | 中；回滚面清晰（只动 `effectiveToken` 与 registry 谓词）。**改写 `external-service.test.ts:180-189`**（那条 `platformTicket: 'spk_platform'` + `legacyBlocked: () => false` 造了生产不可能出现的组合，会继续发绿灯；改成由 `platformSessionExists` 推导出来的同款选项） |
| 1a | **`settings` 串行化写入口（P2）**，必须在 1b 之前 | `settings.ts:143-152` 是**整文件覆盖**；1b 会把 `supersededAt` 变成"每次启动都可能写"，与 `bindings`（默认库）和 `platform` 抢同一个文件 → **会丢默认库** | 中；只加一个进程内串行队列（读-改-写）即可，但要确保所有 `saveSettings` 调用点都走它，否则形同虚设 |
| 1b | **`supersedeLegacyIfNeeded()` 改成幂等重试**（已定，详见 §2.4） | 它是"旧 Key 会不会复活"的安全边界，不能寄希望于"登录那一刻网络恰好正常" | 低；幂等、失败只记日志不阻塞启动 |
| 2 | `managedByPlatform()` 持久化标记 + 三处判据统一（B3） | 不先钉死托管语义，后面每改一处都会在降级态长回旁路 | 中；需要新增一个设置字段，注意与 30 天清理的交互 |
| 3 | `probeKnowledgeConnection` + `workflow` 两处接入平台（第 1、2b 行） | 一处逻辑、两处入口，问答/选择器/标书导入同时对齐 | 中；要同时处理 `sparkiionto` 的"静默放行"（第 3 行），否则等于只修一半 |
| 4 | `getConfig` 去掉 `disabled→mock`、加 `managed/source`（B2） | 这一步之后，"还是 mock"才会真的消失 | 中；两个消费者（设置页 + 雷达 surface `api-client.ts:170`）要一起改 |
| 5 | 雷达改走**同源**：scheme+host 取自 `server.base_url`，**路径常量 `/v1`**（不读 `radar_base_url`、不读 `radar_prefix` 拼串、不改 `api_prefix`） | 有了 0-4，这一步才可验证 | 中；平台四问已答完（§6），无外部依赖 |
| 5b | **来源三态**（C8，**条件项**）：解析 `features.singleMachinePilot`，落地"已登录 / 未登录 / 单机试点"三态 + 单机试点登录页底部弱提示与网络失败时那句"本机平台服务可能未启动"（契约 §9） | 契约 §9 仍要求三态，但 `singleMachinePilot` 这个**字段名在契约 main 与平台代码里均 0 命中**（P4）⇒ 实现前必须有平台答复；否则只能降为两态 | 低；若平台答复为本期不提供该字段，此步降级为两态并删验收 12 |
| 6 | 抽屉接 `platformStatus`（身份 + 地址 + 状态 + 来源三态） | owner 一眼可见；放在 1-5 之后可以一起验收，不会白改 | 低 |
| 7 | 删外部服务页 + 「知识库」改名「知识与数据」+ 旧连接降级为存在性提示（B4） | 必须最后：删页之前它是唯一能自查雷达的地方 | 低（但**不能提前**） |
| 8 | 旧配置写入点字段级闸门（§2.1）+ **C7 两条死路径删除**（`desktopUser` 选项、`registration.ts:292-300` 的客户端 roles 预判）+ 更新源/模型路由的显式结论（第 11、12 行） | 收尾，防旁路重生；C7 放这里是因为两者都属"客户端不该自己决定"的清理 | 低；删预判后**只需给 `tenant.update` 补一条 403 → 「需要管理员权限」的映射**（服务端语义已实测确定）；`share`/`upload` 不加任何权限分支，否则就是死代码 |
| — | 身份与数据目录隔离（`dataDirFor`） | **单独立项，本批次不做** | 高（迁移级） |

---

## 6. 平台依赖 / 已定口径 / 已转出

### 等平台答复

前四个问题已于 2026-12-13 答完（契约 PR #28 → main `3d6b617fc`），本组只剩下面两条：

1. **`singleMachinePilot`（试点怎么告知客户端）**
   - **P4**：契约 §9 仍要求"单机试点"第三态，但 `features.singleMachinePilot` 这个字段名在契约 main（`3d6b617fc`）与平台代码里均 **0 命中** ⇒ 步 5b 与验收 12 在真机上永不会触发，只能靠 stub。请平台明确：**试点状态用什么字段/语义告知客户端**（或明确本期不告知，那我们把 §3.2 降为两态并删验收 12）。
2. **两条路由的授权顺序已部分查明**：`PUT /v1/config/tenant` 的 403 可能来自 `requireRadarAccess`（无雷达资格）或 handler 的 `CanConfigure`（无配置权），**两者文案完全一样**——这就是客户端不能写角色名的直接原因。`CanConfigure` 的具体实现仍未能定位，验收 13/14 仍以真机两种账号的结果为准。

### 已定（不再问，直接做）

- `supersedeLegacyIfNeeded()` 改成幂等重试（三个触发点，失败不影响启动）→ §2.4、§5 步 1b。
- `features.tenderRadar = true` 已实测确认，验收不会退化成"平台未提供"。
- 本批次**不引入** `dataDirFor`（S8）。
- **雷达地址：** scheme+host 取自 `server.base_url`（纯 origin），**路径是客户端常量 `/v1`**；`radar_base_url` 不实现不下发，`radar_prefix` 不参与拼接（只校验/诊断）；单机试点也必须是同源反代。
- **`api_prefix` 恒为 `/api/v1`**：三处硬编码保留，不改成读字段。
- **`user.id` 单一来源 = `user` 表主键**：`/v1/me`、`claim.userId`、`/v1/analyses.userId`、`bootstrap.user.id` 同一套，`du` 已随换票删除 ⇒ 认领态直接比 `bootstrap.user.id`。
- **客户端不做角色授权（C7）**：`desktopUser` 是死选项 ⇒ 删；`registration.ts:292-300` 的 `/v1/me` roles 预判与契约 §4 冲突 ⇒ 删。删后只保留**一条**权限支路：403（雷达信封 `FORBIDDEN`）→ 「**无权限**」。**不写角色名**（用户可同时因两种原因被拒，客户端分不清）；`share`/`upload` 不单独写 403 支路，共用同一个兜底。删预判是去掉假限制，不是降级安全性。
- **权限验用两种账号**：验 200 用有 `radar_member` 的销售；验 403 用无 `radar_member` 且非管理员的账号（契约 PR #30 / `bf381b39` 已把这个第二道闸写进 §8）。
- **配额与审计不进本期**：`share` 每日上限、`upload` 并发/6MB/内存 30 分钟这些限制由平台侧另行推进，本计划不扩写。
- **`assertConfigRole`（`configRole` 那套 `/v1/me` 角色校验）本轮不动**：它是 `saveConfig` 的前置校验（`:436-468` 调用 `:347`），不在七步之内；删它会把本轮从"接线"扩成"清理"。它的去留**随平台托管态闸门落地后单独评估**（托管态下 `saveConfig` 本来就会被闸门拒）。这里写清是"本轮不碰"，不是忘了。
- **来源三态要真落地（C8）**：解析 `features.singleMachinePilot`，三态文案进 §5 步 5b，不只停在 §3.2 的承诺。
- **平台现网只有 1 个库**（`knowledgebase` 1 行，演示库 `Test`）：桌面端接对也只显示这 1 个。

### 已转出 / 单独立项

- **`rag-cache/` 里的知识正文副本**（`ipc.ts:1885`，实测 31MB docx）：与"磁盘不留知识正文"冲突，但**不并入本批次**——接线与存储口径混在一个批次会不可回滚。已记为独立待办，跟设计 v1.5 的 no-cache 口径一起处理。
- **"库里得有库"**：平台现网只有演示库 `Test`，owner 真正要看的两个库在另一套实例里。这是平台/部署侧的数据工作，已由整体负责人单记待办，桌面端不兜。

---

## 7. v1 §7 的两个待测：已测完

| v1 的问题 | 结果 |
| --- | --- |
| 9380 出现在抽屉还是知识库旧表单 | **抽屉**。实测：知识库页 `rag-base-url-input` 计数 0、整页无 9380；抽屉「平台连接」显示 `http://127.0.0.1:9380` + 「已连接 / API Key 已配置」（截图 `%TEMP%/wiringprobe/drawer.png`） |
| 登录后是 `live` 还是 `degraded` | **`live`**（bootstrap 成功，`expiresAt 2027-01-11`，`tenderRadar: true`）。"三条是 degraded 的下游"这个猜想**推翻** |

新发现的两个待确认（不阻塞开工，但影响验收口径）：

1. 「外部服务页显示 mock」在现有文件上**复现不出来**：文件现值 `mode: live`。两种可能——他看时确实是 mock（后来自己切过），或者他切 live 时被 `:457`/`:347` 拒绝从而看起来"改不动"。验收前需要用真机再确认一次他看到的原话对应哪个状态。
2. 30 天清理的触发链依赖 `supersededAt`，而这台机器上它从未被写过（§2.4 / §6），所以"30 天后清理"在这条路径上**根本没有开始计时**——改幂等重试后自然开始计时，验收时把“清理计时器存在”也算一条（可读 `settings.legacy.supersededAt`）。

---

## 8. 与既有文档的关系

- 票/缓存/降级口径见 `SparkiiRAG` 分支 `docs/desktop-login-contract-v1` 的 `docs/design/desktop-login/backend-desktop-side.md`。
- 本文只补那一层：**平台会话已存在，但数据面没有消费它**；以及本稿新增的**谓词三分（§2.0）**——它是所有"降级后长回旁路"问题的共同根。
