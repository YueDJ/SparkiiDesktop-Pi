# 招标雷达聊天 ↔ 列表上下文打通（计划）

Item: 263
日期: 2026-12-16（v2：按架构评审 required edits 修正）
范围: SparkiiDesktop-Pi（客户端主进程 + 雷达 surface + agent 提示词 + `packages/connectors/src/tender-radar/tools.ts` 工具声明 + 测试）。平台侧不改。

## 1. 现象（owner 真机复现）

在招标雷达聊天面板里点「起草团队跟进话术」（提示性问答），
1. 助手问选哪一条；用户说没有特定，助手推荐推荐度最高、且唯一已有团队详评的一条
   （常州信息职业技术大学校内净水服务项目，列表行可见、follow 档、匹配分 73）。
2. 用户说「按这一条写」。
3. 助手回：`tender_get` / `analysis_get` 都报
   **"target is not in the known team catalogue"**，说关键词检索也查不到；
   要用户「先在列表里点选这一行（当前 selected 为空）刷新选中状态」；
   最后只能按列表行字段给草稿，读不到正文与团队详评（截止时间、资质门槛都拿不到）。

## 2. 事实链与根因

### R1（直接原因，已核实）：本机目录预判仍在拦团队读工具
- `apps/desktop/electron/main/external-service.ts` `teamTarget()`（约 1007-1025）：
  若服务声明了 `targetCatalog` 且 action 不在 `targetCatalogExemptActions` 里，
  先读本机目录，不在 ids 里就返回 `TARGET_UNKNOWN`（`target is not in the known team catalogue`）
  并记 `target.unknown_denied`，**根本不发服务端请求**。
- `apps/desktop/electron/main/external-service-registration.ts`：
  `tenderRadarTargetCatalog()`（约 407-431）读的是 `personal/store.json` 的 `data.shared` ——
  那里只记「**本机私有商机**共享给团队」那一刻；平台 `/v1/tenders` 列表下发的团队商机
  从来不会写进去。所以目录既不是授权判据，也不是可读清单。
- owner 2026-12-13 已定「团队商机写操作全放开、授权以服务端为准」，
  于是 10 个写动作进了 `TENDER_RADAR_TARGET_CATALOG_EXEMPT_ACTIONS`（约 254-265），
  但注释明写「读工具（tender.get / analysis.get 等）仍按目录预判 —— 本 PR 也不去动读的口径」。
  结果：聊天对平台上任何团队商机调用 `tender.get` / `analysis.get` 都会失败；
  而雷达详情页走渲染层直连平台，所以列表/详情页能看，聊天读不了。这是授权模型不一致，不是文案问题。
- 现有测试还把这个错误口径钉住了：
  `apps/desktop/test/tender-radar-tools.test.ts` 的
  `no longer consults the local catalogue for these writes, and still fails closed for reads`、
  `keeps the catalogue pre-filter for the read tools the owner did not open`。

### R2（系统性）：聊天与列表是两个数据面，没有「可见即可读」的契约
- 列表/详情是渲染层直连平台；聊天只能通过 `radar.view.get` 拿到渲染层推来的屏幕快照
  （`tender-radar-view-snapshot.ts` + `apps/desktop/agents/tender-radar/surface/index.tsx` 的 snapshot effect）。
- 数据量事实（评审核实）：列表每页请求 `limit: 100`（`index.tsx:436,469`），`buildViewSnapshot` 取前 60 行（`model.ts:1901-1906`），
  主进程再截到 30 行（`snapshot.ts:63,143`）。`visible[]` 来自当前 `visibleItems` 的**窗口**，不是完整列表；
  私有行被剔除后，快照里的行序与屏幕行号还会错位。`selected` 可以为空。
- 提示词/工具契约（`packages/connectors/src/tender-radar/tools.ts:16-50,186-195`）没有写明
  「`visible[]` 里的团队商机 id 可以直接读，不需要先选中」，也没有测试钉住「无选中、多轮指代（推荐→按这一条写）」的完整链路。
- 于是模型在 R1 报错后退化成：让用户先点选该行；拿不到详情就只用列表行字段起草。

### R3（次要）：关键词检索的失败被误报成「查不到」
- `tender.search` 带 `q`/`category`/`region`/`cursor` 任一字段时，若本机隐私开关（`privateModelAllowed` 或 `personalContextAllowed`）开着，
  `external-service-registration.ts:151-165` 直接返回 `PRIVACY_DENIED`——这是隐私设计，不是平台检索坏了；
  store 不可读/解析失败时 `privateContextEnabled` 默认 true（`:140-148`）。
- 平台 `internal/radar/desktop/tenders.go` 的 `q` 是对 `title` 做 LIKE（在平台仓核实；不在桌面仓内）。
- 模型把拒绝/未命中都说成「关键词检索查不到它」。真实原因需实施时在真机日志/复现里确认（是隐私拒绝还是 q 写法未命中）；
  无论哪种，屏幕快照里已有的行都不该依赖检索才能读。

## 3. 方案（删门 + 统一上下文契约，不补丁）

### A. 删掉本机目录门，而不是再给读工具加白名单
1. 架构评审已核实：删除目录门后生产代码受影响的只有 `tender.get` 和 `analysis.get`；
   其余带目标的工具都是已豁免写操作或 `bid.create_project` 的 `handsOff`；没有其他服务声明 `targetCatalog`。
2. 从 tender-radar 服务注册里移除 `targetCatalog` 与 `targetCatalogExemptActions`（`external-service-registration.ts:254-265,407-429,491-492`）。
3. 删除通用层目录门机制：`ExternalServiceDefinition.targetCatalog`、`targetCatalogExemptActions`、
   `teamTarget` 里的 catalog 分支（`external-service.ts:1007-1034` 中 `:1010-1019`）、`targetCatalogExempt()`；
   同时删改测试里假服务对通用字段的用例（`tender-radar-tools.test.ts:646-658`）与
   钉住旧目录口径的用例（`:468`、`:544`、`:773`）。
4. 授权口径只剩服务端：角色检查 + `GET /v1/tenders/:id` 回等 `id` 且 `privacy === 'team'` +
   analysis 仍过 verifyAnalysis（analysis→tender、type/visibility、版本一致）+ 原有审计事件不变。
   服务端 HTTP 200 且 `privacy !== 'team'` 时 → `TARGET_DENIED`（`:1025-1028`）；
   服务端 HTTP 4xx 时 `teamTarget` 返回服务端错误码 + `target tender could not be verified`（`:1022-1023`），不是 `TARGET_DENIED`——
   两种情况都要在测试里分别断言。
5. 死分支处理：`TARGET_UNKNOWN` / `TARGET_CATALOG_UNAVAILABLE` 不再由本机目录产生；
   渲染层/导入映射（`api-client.ts:69-72`、`bid-import.ts:110`、`electron/main/bid-import.ts:196-215`）里的对应文案
   保留为未知错误码兜底还是清理，实施时明确并在计划/PR 写一句；不得因此吞掉新暴露的
   `ROLE_DENIED` / `ROLE_UNAVAILABLE` / `ANALYSIS_UNAVAILABLE` 等错误。保留 `safeTargetId` 拒绝伪装 id 的既有断言（`:773` 后半段）。
6. 否定式断言（删掉它会退回什么行为）：
   - 平台团队商机、**不在**本机 shared 目录、甚至 `personal/store.json` 缺失/损坏时，
     `tender.get` 与 `analysis.get` 必须成功；用 spy 断言读路径**一次都没有读取** `personal/store.json`，且不产生 `target.unknown_denied`；
   - 断言错误信息 `target is not in the known team catalogue` / `TARGET_UNKNOWN` 在有效团队商机读路径上不可达。

### B. 统一「屏幕上下文」契约（聊天看到的 = 列表在渲染的窗口）
定义并写进提示词/工具描述 + 测试的契约：
1. `radar.view.get` 的 `visible[]` 是当前筛选/排序下列表可见行的**窗口**（来源同 `visibleItems`，最多 30 行；
   屏幕最多可显示 100 行）；带 `counts`、`truncated`，私有行被剔除后行序与屏幕行号可能错位。
   模型不得把 `visible[]` 当全表，不得按屏幕行号指路；超出窗口的行只能请用户点选或缩小筛选。
   `selected` 是 UI 的选中态，不是读详情的前提。补一条超过 30 行的截断用例。
2. 任何 `visible[]` 中的团队商机（以及本会话里助手刚推荐/用户刚指认的那一行），
   模型可以直接用它的 id 调 `tender.get` / `analysis.get`；
   **不得要求用户先去列表点选某行**，`selected == null` 时也照读。
3. 多轮指代与三种 contextMode：
   - 「这一条 / 按这条 / 第一条」解析自本会话最近一次列出的/推荐的行；有歧义时用标题向用户确认，不猜。
   - `contextMode = list`：列表上下文，快照带当前窗口行。
   - `contextMode = tender`：快照仍带 `visible[]`；`selected` 可能因隐私规则/状态失效为 null。
     此时不得把最近打开过的商机当成当前锚点；没有锚点就按列表上下文回答，或让用户指明标题。
   - `contextMode = none`：快照仍返回 `counts`/`scope`/`privacy`，但 `visible`/`selected`/`filters` 清空；
     模型不得假装看过列表。**已经进入对话历史的行不会因切到 none 而消失**，提示词不得承诺「完全不记得」。
     切换上下文/筛选要立即反映到快照。补对应测试。
4. 取数顺序：当前屏幕快照 → 需要时按 id 读 `tender.get`/`analysis.get`；`tender.search` 只在屏幕窗口不够、
   或用户要搜屏幕外内容时用。
   错误面按模型**实际能看到的东西**写（`handleConnectorRead` 把读工具错误码一律压成 `CONNECTOR_DENIED`，
   模型只拿得到 `message`，`ipc.ts:2237-2239`）：
   - `tender.search` 隐私开关下消息是「自由文本搜索和游标在私有上下文开启时不可用」→ 如实解释
     「当前开启了我的商机/我的补充，关键词检索受限；屏幕上的商机仍可直接读」，**不许说成「查不到」**；
   - 目标读失败消息是「target tender could not be verified」/「target could not be verified」等 → 不编造原因，说明读不到并可请用户稍后重试；
   - 提示词不得依赖 `PRIVACY_DENIED` / `TARGET_DENIED` 等模型看不到的错误码。不许把内部错误串/工具名/JSON 转储给用户。
5. 工具描述/提示词同步更新：`packages/connectors/src/tender-radar/tools.ts:16-50,186-195`（模型实际读到的 schema/description，
   旧描述还写着 `exact targetTenderId`、surface 不在时退回 `tender.search`）、
   `apps/desktop/agents/tender-radar/agent/prompts/system.md`；`agent/tools.yaml`、`capabilities.ts` 只列名字，按需同步。
   为新描述加断言。
6. 不改隐私边界：私有行仍受 `privateModelAllowed` / `personalContextAllowed` 控制；
   本机私有商机仍走本地工具与既有开关；不改写操作确认框、不替用户执行写操作。

### C. 覆盖测试与验收
1. 主进程（`apps/desktop/test/tender-radar-tools.test.ts` 等）：
   - 平台团队商机不在本机目录（目录为空/损坏/不存在）→ `tender.get`、`analysis.get` 成功；
     调用序列仍含角色/目标回等/analysis 校验，审计 `target.allowed` 有、`target.unknown_denied` 无；
     用 spy 断言读路径没有读 `personal/store.json`；
   - 两条拒绝路径分别断言：HTTP 200 且 `privacy !== 'team'` → `TARGET_DENIED`（零数据）；
     HTTP 4xx → 返回服务端错误码（不是 `TARGET_DENIED`）且消息为 `target tender could not be verified`；
     模型经 `handleConnectorRead` 看到的错误码为 `CONNECTOR_DENIED` + 相应 message；
   - 更新/删除原来钉住「读工具仍过目录」的用例与通用字段假服务用例，并新增上述否定式断言。
2. 雷达 surface / 聊天（`apps/desktop/test/tender-radar-surface.test.tsx` 等）：
   - 列表态无选中：快照 `visible[]` 含当前列表窗口行、`selected: null`，切换筛选立即更新；
   - >30 行截断用例：`truncated`/`counts` 如实，私有行剔除后不按屏幕行号映射；
   - 三种 contextMode：`list` / `tender`（有 selected 与 selected=null 无锚点）/ `none`（仍有 counts/scope/privacy、无行内容）；
     切会话清理快照；
   - 复现场景的链路级用例：无选中 → 推荐/指认 `visible[]` 中一条不在本机目录的团队商机 →
     `tender.get` + `analysis.get` 成功 → 回答能引用详情/详评事实（测试不依赖真实模型时可拆成工具集成 + 提示词/工具描述契约断言，
     但必须有一条测试能在删掉 B 的口径/恢复目录门时变红）。
3. 工具描述/提示词契约断言（`tools.ts` 新描述 + `system.md`）：无选中可直接读、窗口/截断、隐私拒绝如实说。
4. 校验命令：`pnpm -r typecheck` + 目标 vitest 套件（主进程工具、radar surface、chat、connectors）全绿；
   合入要求 CI 绿。
5. 真机/联调复验（dev 构建，按 owner 当前登录态或可复现 fixture）：
   不点选任何行，在聊天里请求起草团队跟进话术并指定列表里那条团队商机，
   确认能读到正文/团队详评，不再出现「请先在列表里点选这一行」或 `known team catalogue`。

## 4. 预期涉及文件

- `apps/desktop/electron/main/external-service.ts`（删目录门分支/方法）
- `apps/desktop/electron/main/external-service-registration.ts`（删 `tenderRadarTargetCatalog`、豁免名单与注册）
- `packages/connectors/src/tender-radar/tools.ts`（**模型实际看到的工具 schema/description**）
- `apps/desktop/agents/tender-radar/agent/prompts/system.md`（上下文/指代/检索/隐私口径）
- `apps/desktop/agents/tender-radar/agent/tools.yaml` / `capabilities.ts`（只列名字，按需同步）
- `apps/desktop/electron/main/tender-radar-view-snapshot.ts`（仅在需明确/补齐字段时；保持隐私清洗）
- `apps/desktop/electron/main/ipc.ts` / `api-client.ts` / `bid-import.ts`（死错误码分支处理，如需）
- `apps/desktop/test/tender-radar-tools.test.ts`、`apps/desktop/test/tender-radar-surface.test.tsx`、相关聊天/connectors 测试
- `docs/superpowers/plans/2026-12-16-radar-chat-context-wiring.md`（实施 PR 时落库本计划，含 v2 修正）

## 5. 明确不做

- 不改平台 `/v1/tenders`、`/v1/analyses` 接口与鉴权，不改平台检索实现（除非实施前核实发现平台确有缺陷，再单列）。
- 不放开本机私有商机/私人批注/联系人给模型；不改隐私开关语义。
- 不新增聊天写操作能力；写操作仍走用户界面确认。
- 不改 UI 视觉布局（除非复验发现聊天/列表交互本身缺失必要入口，另报架构师）。
- 不改变读工具错误码被压成 `CONNECTOR_DENIED` 的现有映射（本次按实际消息面写契约；若未来要保留类型化错误码，单列）。

## 6. 架构评审记录

- 2026-12-16 首轮：**PASS with required edits**（4 条 required edits 已并入 v2：截断事实与契约、错误面按实际可见 message 写、三种 contextMode 边界、`packages/connectors/src/tender-radar/tools.ts` 纳入范围；非阻塞项亦已并入）。
- 完整评审见 `work-specs/2026-12-16-arch-review-result.md`。

## 7. 实施记录（落地决策）

- **死分支处理（§A5）**：`TARGET_UNKNOWN` / `TARGET_CATALOG_UNAVAILABLE` 的渲染层文案与主进程导入映射保留为**旧版本/异常信封的防御性兜底**，不再由任何本机目录预检产生；`api-client.ts` 同时显式补齐 `ROLE_DENIED` / `ROLE_UNAVAILABLE` / `ANALYSIS_UNAVAILABLE` 三条新暴露闸门错误的文案，避免它们落进网络/未知错误兜底。
- **否定式断言与钉住的修复**：
  - `tender-radar-tools.test.ts` 的 `reads a platform team tender and analysis without the local store (valid/corrupt/missing) ... never reads personal/store.json` 钉住「删除本机目录门 + 读路径不读 `personal/store.json`」；`tender-radar-local-actions.test.ts` 的 `production registration allows team reads from a missing local store...` 直接走生产 `registerTenderRadarExternalService` 注册，恢复目录门/注册字段会变红。
  - `tender-radar-tools.test.ts` 的 `denies a server record whose privacy is not team ...` 钉住 HTTP 200 + `privacy !== 'team'` → `TARGET_DENIED`；`keeps the server/transport error ... 4xx ... never TARGET_DENIED` 钉住 HTTP 4xx → 服务端传输码 + `target tender could not be verified`；`ipc.test.ts` 的 `connector_read flattens external read denials ...` 钉住模型侧只看到 `CONNECTOR_DENIED` + 对应 message。
  - `tender-radar-context-mode.test.ts` 的 `'list'` / `'tender'`（`selected=null`）/ `'none'` 与 `visible 窗口与截断` 用例钉住快照窗口/截断/三种 contextMode；`tender-radar-context-switching.test.tsx` 钉住列表态无选中 + 改筛选立即重推 + `tender` 快照仍带 `visible[]`。
  - `tender-radar-chat-context-contract.test.ts` 钉住 `packages/connectors/src/tender-radar/tools.ts` 工具描述与 `agent/prompts/system.md` 的上下文契约（无选中可直接读、30 vs 100 截断、隐私拒绝如实说）。
  - `tender-radar-tools.test.ts` 的 `reads by id from a list snapshot with selected:null ...` 串联渲染快照 → 主进程消毒 → 不在本机目录的团队商机 `tender.get` + `analysis.get` 成功。
