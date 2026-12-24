# 招标雷达生命周期 P1 · Desktop 侧系统设计（对齐 contract-v1.md v1.1 @1f6e4d6fd 合并后基线，含 PR #76 M-1 限定）

- 状态：**评审稿 v6（docs-only，不写代码；对齐 `SparkiiRAG` main `@1f6e4d6fd145b7c2e4779bdf6820f4c5ced62262`（PR #73 + PR #76 已合并；`contract-v1.md` 627 行、`review-resolution.md` 190 行），契约按版本+节号引用）**。
- 契约依据：`SparkiiRAG` main `@1f6e4d6fd145b7c2e4779bdf6820f4c5ced62262`（PR #73 合入 `@6ddfad79` 后叠加 PR #76 M-1 限定合并）：`contract-v1.md` v1.1（627 行，冻结验收依据；含 R1–R5、M-1–M-12、追加口径 ①/② 与 PR #76「M-1 限定」；§8.4#7=L576/§9.1=L584/§9.2=L585）、`platform-design.md` v1.1（634 行）、`review-resolution.md`（190 行，含新增「M-1 限定」记录行）；`contract-v1-addendum.md` 已被 v1.1 吸收并标 superseded（列表批注计数与 `error.current` 显示名字段两条被 owner 裁定 10 撤回）。三条 PlatformOwner 追加口径（读 403 不清登录令牌/旧附件副本按配额/analyses 归档先于 revision）已落契约 §6.2/§6.3/§9.2、§9.4、§3.1#9；本文按版本+节号引用最终冻结文本。
- 基线：Desktop `main@2ff83059a85b3e696db0921bded658065cd8f4ca`（本仓库）。本文所有 `path:line` 均对应这个提交。
- 约束：只改 `docs/**`，不改代码/测试/配置；不保存任何密钥/token 真实值；弹窗一律 APP 内；不自行 merge/rebase 到 main。
- 引用约定：`contract-v1.md §X` 指 v1.1 契约；`platform-design.md` 指 v1.1 平台实现设计；`desktop-spike` 指 `SparkiiDesktop-Pi/radar-storage-facts/RADAR-P1-SPIKE-DESKTOP.md`（只读参考，不复制进本仓库）；本仓库路径一律相对仓库根。短文件名引用仅用于同段已出现完整路径后的续引，完整路径清单见文末。

---

## 0. 结论摘要（核心设计决定，先看这 10 条）

1. **团队商机缓存与同步协调器放主进程**：`RadarLifecycleService` + `<dataDir>/radar-lifecycle.db`（SQLite）保存云缓存、delta 状态、批注缓存、附件索引；渲染层只通过本地 action 读快照/触发同步/写后回填。平台 userId 只在主进程（`apps/desktop/electron/main/platform-session.ts:471-473`），`PlatformStatusView` 不暴露 userId（`apps/desktop/electron/preload/api-types.ts:584-618`）；`settings.platform.userId` 必须与当前票/会话代际绑定（§2.3/§3.8，N3）。
2. **用户数据与云缓存分家**：`manual/overlays/annotationDrafts` 按账号分桶（旧 OS 桶：**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；账号桶 schema 永不含 `shared`/`privacy`；合并视图只读呈现旧桶 `shared`；允许的旧桶 `shared` 定向写使旧 `personal/store.json` 字节可变；账号切换/登出本身不主动改写旧桶）；**旧 OS 桶 `shared` 是唯一 shared**；云缓存/同步状态/附件索引是可重建缓存。`SYNC_TOKEN_INVALID` 只清元数据缓存（含 `radar_tender_removed`、附件索引），**不碰**用户桶/`project.json`/`privacy/*`；附件字节按版本键可保留（contract §6.4）。
3. **delta 用单一 `archiveState=all&includeReject=0` 窗口**；首次全量 token `full:true`（多页全程 `removed=[]`），只有 `hasMore=false` 才原子写 `syncToken`（`full:false`）；搜索走 `/v1/tenders`（旧参数含显式 `archiveState=active`→offset，archived/all/buyer/deadlineFrom/To→keyset），不写 token、不回写缓存。
4. **写路径**：`If-Match: W/"<revision>"` 取自确认弹窗打开时的 `Tender.revision`；新接口强制，旧接口可选（无则旧并发）；旧接口（除 analyses 24h）忽略 `Idempotency-Key`（contract §5.1），新接口强制持久幂等；`WriteGate` 只包实际请求函数，同一确认拍连点 N 次 = 1 次请求。
5. **409/428 停在人工**：不自动重放写。`REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED`/428 的 `error.current`（若有）用共享 `applyConflictCurrent` 合并本地行、清 `detail_revision`、至多刷新一次不带 `If-None-Match` 的详情；APP 内常驻 `DecisionCard`，保留草稿/输入，用户重新确认才发新请求。`error.current` 精确键集按 contract §4（不返回显示名字段，owner 裁定 10）；`claimedBy` 空→「未认领」，非空优先本地已知 `ownerName`，否则「已认领（其他成员）」，不显示短 userId。
6. **归档只读**：本地先禁认领/释放/推进阶段/新分析/上传附件；只开结果回填（`won`/`lost`+`note` ≤4000）、批注、反馈、导出、取消既有分析、读详情/原文/附件/时间线/历史 L3/导入标书。结果回填仅认领人或管理员（`CanClaimAny`）可成功（owner 裁定 2，不加豁免）；**桌面实现选择，非契约强制要求：未认领归档行（`claimedBy` 为空 + 归档态）在确认前固定提示 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（contract §4/§7.2/§9.16 允许确认前自行提示，非强制）；判断不依赖当前用户 id/角色，已认领归档行不显示该通用提示；普通成员提交返回 403 后展示同文案常驻卡，请求计数 1、不重试（不自动重发、不提供重试动作）**。
7. **删/排除不静默消失**：`removed` 或 `TENDER_DELETED`/404 落本地 tombstone（`radar_tender_removed`），列表给移除计数条与视图、详情给「内容已下线」页；未知 id removed 幂等忽略（不写 tombstone/不计数）；不冒充网络错误。
8. **团队批注与本地批注物理分离**：团队可见 `radar_annotation` 走 `/v1`；本机 `overlays` 私有；只有用户显式确认才批量导入（`sourceLocalId = note.id`，`importedItems` 逐条映射 `platformNoteId`，`tenderRevisions` 逐 tender 回填）；列表**不显示批注计数**（owner 裁定 10，服务端不返回、桌面不编造）；打开详情/批注 tab 后按 `GET /annotations` 已加载结果展示数量。
9. **附件**：账号根 `radar-cache/accounts/<accountKey>/attachments/<tenderId>/v<attachmentsVersion>/<attId>.<ext>`（相对键字面一致），缺字段回退 `v<version>`；索引表活跃/归档分额清理（归档优先级低于活跃、超归档配额可清，最终总量有上限）；supersede 后本机已下载副本在配额内仍可读。
10. **标书项目 = 平台账号资产（owner 裁定 1）**：归属/认领只适用于 `source?.kind === 'tender-radar'` 的雷达导入项目，`project.json.source.accountId` 为准（缺省 `local`）+ `snapshot?: {title:string; buyer?:string; deadline?:string; contentVersion?:number; fetchedAt:number}`；无 `source` 的手动/历史项目保持现有可见性（不按账号隐藏、不列入未归属列表）；默认不跨账号可见/判重/不共享导出；旧 `local` 雷达导入项目登录后在 APP 内「本机未归属项目」入口逐项/批量认领（ConfirmModal、§8.4 专用 fenced 原子写例外、失败回滚保留 local、取消不写；同 `targetTenderId` 冲突提示不自动新建/覆盖）；打开已有项目零雷达网络。

---

## 0.1 契约 v1.1 口径落地总表（按 `contract-v1.md` v1.1 节号引用；逐条落实或标「桌面侧无需改动」）

| # | contract-v1 v1.1 冻结口径 | Desktop 落点 | 状态 |
|---|---|---|---|
| 1 | `archiveState=active|archived|all`（缺省 active，`all`=active∪archived 绝不含 excluded）；归档详情 200/无权 403/不存在 404；软删/excluded 404（§3.1#1/#3、§7.1） | 列表生命周期筛选（§9.3）；详情归档只读（§4.3/§9.3）；tombstone（§4.4） | 落实 |
| 2 | delta `removed` 原因/优先级 `deleted > excluded > archived/unarchived > band_reject`；首次全量 token `full:true` 多页 `removed=[]`；仅 `hasMore=false` 持久化 `syncToken`（full:false）；`SYNC_TOKEN_INVALID` 只清元数据缓存（含 `radar_tender_removed`/附件索引），附件字节保留（§3.1#2、§6、§9.2） | 同步状态机（§3.3）；removed 表（§3.4）；重建（§3.5） | 落实 |
| 3 | ETag 304 仅优化：详情 `W/\"<revision>\"`；列表/delta/news 弱摘要；403/404 不 304（§6.4） | 详情仅 `detail_revision==revision` 可带 If-None-Match；搜索页同请求指纹才带（§3.6） | 落实 |
| 4 | `GET /v1/tenders` 新增 `archiveState/buyer/deadlineFrom/deadlineTo`；表 3.1-A：仅旧参数（含仅 q、**显式 archiveState=active**）→offset；archived/all 或 buyer/deadlineFrom/To → keyset；q 仅 title；日期半开 `[from,to)`（§3.1#1、§2.8） | 搜索态映射表（§9.3 A）；`scope=mine` 与本地「我的」分离 | 落实 |
| 5 | `If-Match: W/\"<revision>\"`；旧可选、新强制缺 428（**可带 current**）；409 `error.current` 精确键集按 §4（不含显示名）；所有 tender 写回包全集 `revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason` + 专属字段（§3.0-4/5/7、§4） | 写表（§5.1）；If-Match（§5.2）；409/428（§5.3）；传输链（§5.5） | 落实 |
| 6 | 归档写矩阵（含控制台）：禁 claim/release/reassign/推进阶段/新分析/控制台上新分析/客户端上传/非结果 status；允许结果回填 `won/lost`（仅 owner/`CanClaimAny`）、批注、反馈、导出、取消分析、读、导入标书；管理台补附件/归档恢复等管理端点（§7.2） | 只读态矩阵（§4.3/§9.3）；结果回填（§5.6）；管理台/控制台桌面不调用→无需改动 | 落实（桌面无 `/api/v1/radar/*` 调用，`external-service-registration.ts:301-331`） |
| 7 | `radar_annotation`：team 可见；无读权限 403，有读权限但不可见 404；作者改/软删；`/v1` 与 `/api/v1/radar/admin/*`；`body MEDIUMTEXT` 20k Unicode 字符且 ≤80k UTF-8 字节；`updatedAt=createdAt`；导入 `{imported, importedItems:[{sourceLocalId,tenderId,id}], skipped, tenderRevisions:[{tenderId,revision}], revision}`，顶层 revision 仅提示（§2.4、§3.2、§5、§8.4、§9.3/9.9） | 批注缓存/UI/草稿/导入（§6）；`canEdit` 用服务端；`importedItems` 直接映射；`tenderRevisions` 逐 tender 回填 | 落实（`/admin` 端点桌面侧无需改动） |
| 8 | 附件：`attachmentsVersion` 独立 +1；相对键 `<tenderId>/v<attachmentsVersion>/<attId>.<ext>`，允许账号根前缀 `radar-cache/accounts/<accountKey>/attachments/...`；缺字段回退 `v<version>`；superseded 404；`clearAttachments`/`ReplaceEvidence` supersede 不硬删；读路径过滤 superseded；**旧键不再作为当前命中键，旧副本按桌面配额保留或清理**（§9.4 最终冻结；§2.1、§3.1#5、§6.4 platform-design） | 账号级根路径/索引/迁移/配额（§7）；归档副本可读（§7.3）；文案修正（§7.4） | 落实（BLOCK 14/D-3） |
| 9 | 时间线事件目录/排序 `occurredAt DESC, id DESC`（含 `kind=analysis` 与可选 `shared`）；旧四类 id 保持 `version-/claim-/job-/followup-`，新事件 `claim-release-/annotation-/feedback-/analysis-/export-/attachment-/audit-/opportunity-`；历史导出仅 `radar_export` 台账行进时间线；`exportId`=真实台账 id 并入 ticket `eid`；下载仅更新该行（§2.5、§2.6、§3.1#11-13） | 扩展 normalize/渲染（§4.3/§5.5）；exportId 当 opaque、下载只用响应 `url`（§4.3/§5.1）；不新增台账页 | 落实 |
| 10 | 时间与时区：服务器本地偏移 RFC3339（+08:00），日期参数半开 `[from,to)`（`YYYY-MM-DD` to 为次日 00:00 不含）；`deadlineBefore/After` 旧语义不变；sweep 同 `NOW()-7d`（§2.8、§3.1#1、§7.1） | 搜索日期（§9.3 A）；时间展示按时间戳解析（§4/§9）；不假设 UTC `Z` | 落实 |
| 11 | 单组织无 `tenant_id`；`radar_sequence` sequence-first 发号；B3 事务边界（§2.1.1/§2.2、platform-design §3） | 桌面只消费 `revision`；类型无 tenant 字段（`types.ts:92-103,217-239`） | **桌面侧无需改动**（平台内部实现） |
| 12 | `/v1/me` additive `capabilities:{lifecycle,delta,annotations,writeIdempotency}` 恒出现；旧服务端无字段即 legacy；四布尔逐位门控（各控对应路径，§1.3/§3.7）；禁止用 `/tenders/delta` 404 判定（§3.0-8、§3.1#0、§9.12） | 能力探测/legacy（§0.2 表 #1、§1.3、§3.7、§5.5）；测试旧服务端 JSON 404 stub 与部分位为 false | 落实 |
| 13 | 标书项目归属=平台账号资产，但只适用于 `source?.kind === 'tender-radar'`（无 source 手动/历史项目保持现有可见性，不隐藏不可认领）；`source.accountId`、旧 local 可认领、默认不跨账号可见/判重/共享导出；`source.snapshot` 精确形状 `{title,buyer?,deadline?,contentVersion?,fetchedAt}`；旧项目不重写；source 不存归档状态（§9.14/9.15、§10.1） | §2.6、§8 全节；`normalizeSource`/`sourceTag` round-trip | 落实（owner 裁定 1） |
| 14 | 本地分桶/旧桶保留；账号桶 schema **不含 `shared`/`privacy`**；旧 OS 桶 `shared` 是唯一 shared（**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；账号桶 schema 永不含 `shared`/`privacy`；`personal.load` 合并视图只读呈现旧桶 `shared`）；隐私不按账号重置；`annotationDrafts` 归一化；文案/重复点击/409/403 客户端义务（§9.1–9.17） | §2.3/§2.4/§6.6/§5.4/§9 | 落实（contract §9.1 M-1，见 §2.3） |
| 15 | 列表/详情/批注 **不显示批注计数**（P1 撤回；桌面不得编造未加载计数）；`error.current` **不返回显示名**（fallback 本地已知 ownerName，否则「已认领（其他成员）」，不显示短 userId）；`anchor`/`basedOn` 不落库；旧 `feedback.id` + `feedbackId`（§2.1、§2.4、§3.1#11、§4、§9.7/9.9/9.17、§10.1） | §6.2（仅详情/批注 tab 按 GET annotations 已加载结果计数）；§5.3/§9.3 C fallback；§4.3 时间线；§5.1 feedback | 落实（owner 裁定 10 撤回两条） |
| 16 | 资讯：无参数 `GET /v1/news` 仍顶层数组+旧 7 字段（不加新字段）；带参数/`/v1/news/:id` 新字段；`radar_news.revision`（§3.1#17/#18） | 现有 `listNews` 无参数不动（`client.ts:348-350`） | **桌面侧无需改动**（P1 不新增资讯 UI；仅共享错误链升级） |

---

## 0.2 已定口径与仅余门禁（先读）

### 6 项契约最终核对结果（`contract-v1.md` v1.1 已定死；按版本+节号对齐）

| # | 项目 | contract-v1 v1.1 最终文本 | 本稿落点 |
|---|---|---|---|
| 1 | `/v1/me` capabilities 精确键名 | `GET /v1/me` additive `capabilities:{lifecycle,delta,annotations,writeIdempotency}` 四布尔恒出现；旧服务端 200 无字段即 legacy；对象存在时四布尔逐位门控（`lifecycle/delta/annotations/writeIdempotency` 为 false 时禁用对应路径），不得用 `/delta` 404 判 legacy（§3.0-8、§3.1#0、§9.12） | §0.2 表 #1、§1.3、§3.2、§3.7、§5.5、§10.2 #3/#51 |
| 2 | `source.snapshot` 精确可选性/空值 | `snapshot?: {title:string; buyer?:string; deadline?:string; contentVersion?:number; fetchedAt:number}`；`fetchedAt` epoch ms；`deadline` RFC3339 带偏移（空值省略或 null 由桌面归一化统一）；buyer 原始 purchaser；title 原值不截断；平台不解析不校验；旧项目不重写；source 不存归档状态（§9.15） | §2.6、§8.1、§10.2 #43 |
| 3 | `importedItems`+`tenderRevisions` 精确形状 | 200 `{imported, importedItems:[{sourceLocalId,tenderId,id}], skipped:[{sourceLocalId,tenderId?,reason,existingId?}], tenderRevisions:[{tenderId,revision}], revision}`；`importedItems` 按请求顺序且 `imported==len`；`tenderRevisions` 每受影响 tender 最新 revision；顶层 `revision` 仅提示（多 tender 取最大），不用于父行回填（§3.2#23、§9.3） | §5.1、§6.1、§6.4、§10.2 #26/#40 |
| 4 | 428 是否带 `current` | **允许带** `error.current`（与 409 同形状，可定位时应带；§4、§3.0-7/§8.2）；校验顺序冻结：①权限/可见性(401/403/404) → ②新接口幂等重放 → ③If-Match 428/格式400 → ④删除/归档检查(TENDER_DELETED/TENDER_ARCHIVED) → ⑤revision 409 REVISION_CONFLICT → ⑥业务校验；桌面若 428 带 current 按 409 合并，无 current 则只刷新详情一次（§4、§9.7） | §4.2、§5.3、§5.5、§9.3 C、§10.2 #17/#21/#39 |
| 5 | 时间偏移/`deadlineTo` 边界 | 全部时间以服务器本地偏移 RFC3339（+08:00）存取/输出，不转 UTC；`YYYY-MM-DD` 发送字符串由服务端按服务器时区解释为当日 00:00，统一半开 `[from,to)`：`to`/`deadlineTo` 表示次日 00:00 不含；RFC3339 按瞬时 `>=from`/`<to`；旧 `deadlineBefore/After` 保持 RFC3339 `<=`/`>=`（§2.8、§3.1#1 表 3.1-A） | §9.3 A、§4.3 时间展示、§10.2 #46；统一去掉 UTC 假设 |
| 6 | `SYNC_TOKEN_INVALID` 是否清附件字节 | **只清云端元数据缓存**：`radar_tender`/`radar_annotation_cache`/`radar_tender_removed`（属元数据）/`radar_attachment_cache` 索引 + `syncToken`；**附件字节不强制删**（按 `attachmentsVersion` 键可重新命中，按桌面配额清理）；读 403（FORBIDDEN/ACCESS_DISABLED 统一）清云端元数据缓存+附件索引字节+重置 syncToken，但不清理登录令牌（仅 401 清）；恢复后首次全量（contract §4/§6.4/§9.2 最终冻结；追加口径 ①） | §3.5、§3.7、§10.2 #9/#10 |

### 已定口径（owner 2026-12-25 裁定 + contract-v1.md v1.1 定稿）

- **owner 裁定 10 撤回两条**：P1 **不显示列表批注计数**（服务端不返回，桌面不得编造未加载计数；批注数仅在打开详情/批注 tab 后按 `GET /annotations` 已加载结果展示，截断标「已加载」）；`error.current` **不返回显示名字段**（固定键集按 contract §4；`claimedBy` 空→「未认领」，非空优先本地已知 `ownerName`，否则「已认领（其他成员）」，刷新详情后补名；不得把 userId 当显示名渲染，不显示短 userId）。
- **标书项目归属（owner 裁定 1）**：平台账号资产但只适用于 `source?.kind === 'tender-radar'` 的雷达导入项目；无 `source` 手动/历史项目保持现有可见性（不得被账号过滤隐藏、不列入不可认领未归属列表）；旧 `local` 雷达导入项目不删不猜、登录后 APP 内「本机未归属项目」入口逐项/批量认领（ConfirmModal、§8.4 专用 fenced 原子写例外、失败回滚保留 local、取消不写；同 `targetTenderId` 冲突提示，不自动新建/覆盖）；默认不跨账号可见/判重/不共享导出（§8）。
- **归档未认领结果回填（owner 裁定 2 / contract M-2/§7.2/§9.16）**：保持现状仅 owner 或 `CanClaimAny`，平台不加豁免；**桌面实现选择，非契约强制要求：对未认领归档行（`claimedBy` 为空 + 归档态）在确认 `won/lost` 前固定提示 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（contract §7.2/§9.16 允许确认前自行提示，非强制；不按当前用户是否 owner/管理员区分），已认领归档行不显示该通用提示；普通成员提交返回 403 后展示同文案常驻卡，请求计数 1、不重试（不自动重发、不提供重试动作）**（§4.3/§5.3/§5.6/§9.3 B/C）。
- **sweep（owner 裁定 3/4）**：排除 `band='reject'`（测试库 30 行）；21 行历史 `deadline_passed excluded` 保持 excluded 不迁移；桌面只按响应 `archiveState/archiveReason` 展示，不推断扫描范围。
- **旧接口 `Idempotency-Key`（B4/owner 7）**：旧 `/v1` 写（claim/release/status/cancel/feedback/export/opportunities/uploads/config）与控制台旧写一律忽略 `Idempotency-Key`；`POST /v1/tenders/:id/analyses` 唯一例外沿用 24h `radar_idempotency`；只有新接口走 `radar_write_idempotency`（无 TTL）；桌面旧写不依赖服务端去重且不自动重试（§5.1/§5.4/§5.5）。
- **写通道 If-Match 来源（owner 24/§9.11，两端冻结）**：**按钮/界面确认写**用打开确认模态/编辑器时捕获的 `expectedRevision`（背景 delta/详情刷新不更新它；没有捕获时回退当前缓存 `radar_tender.revision`，无缓存先读一次详情）；**模型工具写**用主进程缓存 `radar_tender.revision` 列（无则按 §5.7 N2：`capabilities.lifecycle===true` 才先 GET 详情取 revision 并注入 If-Match；`capabilities` 对象存在但 `lifecycle===false` 视为旧/禁用并发，不带 If-Match 且不要求先 GET 详情；capabilities 缺失=legacy 同样不带；`/v1/me` 未返回/失败=capability_unknown 不发起工具写）。主进程只校验格式并注入 header，**不得用最新缓存值替换渲染层传入的 expectedRevision**；两者共用同一 header 注入与「一次尝试一个 `Idempotency-Key`」（每次尝试 UUID、不重复生成、传输重试复用）。409/428 不自动重放，把 `error.current` 回传模型/界面；主进程 `applyConflictCurrent` 合并本地行、`detail_revision` 失效并至多刷新一次不带 If-None-Match 的详情；白名单放行 `status.note` ≤4000（§5.2/§5.4/§5.7）。
- **本地分桶/身份（§2.3/contract §9.1，N3 代际绑定）**：登录/bootstrap 持久化 `platform.userId` 并与当前票/会话代际绑定：登录响应含 `user.id` 则原子写新 userId；无 `user.id` 则新票落盘前先清旧 userId；`handleAuthFailure`/登出/换票路径同步清除；`resolveAccount()` 第 2 级只信同一会话代际写入的 userId（不匹配即 `unconfirmed`，绝不回退 `'local'`）。有票无 userId=`unconfirmed` 不写任何账号桶/云缓存/拒绝项目导入/工具写/草稿；`local` 仅无票 loggedOut。**账号桶 schema 不含 `shared`/`privacy`；旧桶 `shared` 不迁移，写操作仍落旧桶（**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**）；`personal.load` 合并视图只读呈现旧桶 `shared`**；隐私账本保留 OS principal（§2.3/§3.8）。
- **时间/事件/导出（B5/B6/B10）**：本地偏移 RFC3339；日期半开 `[from,to)`；旧四类 id 保持 `version-/claim-/job-/followup-`、新事件 `claim-release-/annotation-/feedback-/analysis-/export-/attachment-/audit-/opportunity-`；`exportId`=真实台账 id 并入 ticket `eid`，下载仅更新该行；历史审计导出不进时间线（§2.5/§2.6/§4.3/§5.1）。
- **批注/附件/能力（B7/B8/B12）**：`body` MEDIUMTEXT，20k Unicode 字符且 ≤80k UTF-8 字节，`updatedAt=createdAt`；导入 `importedItems`+`tenderRevisions`；`/v1/me capabilities` 四布尔；`attachmentsVersion` 账号根前缀允许。
- **其它已定**：`archiveOverride` 不向普通用户展示；`version`/`contentVersion`/`attachmentsVersion`/`revision` 分工；`status.note` 本地 4000 预校验；批注列表/详情无 ETag；解析完成 bump 重下载不回退；`428` 带 current 按 409 合并。

### 仅余门禁（非桌面设计阻塞）

1. **生产只读补核 + 10 万行压测硬门禁（运维，非桌面设计阻塞）**：按契约 §10.2 / platform-design §10.3/§11，开启 sweep/上生产前完成生产 113 只读补核与 `radar_sequence`/10 万行 delta+首次全量压测，期间 `RADAR_ARCHIVE_SWEEP=off`。桌面同步常量（limit=100、前台 60s/定时 5min）可调。


---

## 1. 目标、非目标与兼容边界

### 1.1 目标

1. 把归档生命周期（`archiveState/archivedAt/archiveReason`）落到桌面列表、详情、附件、时间线、L3 与所有写入口。
2. 用 delta + 主进程缓存替代现有「每次 `load()` 整页替换、失败清空团队行」的读路径（现状：`apps/desktop/agents/tender-radar/surface/index.tsx:489-508`，失败时 `setItems([...local.manual])` 在 `:506`），实现可离线、可恢复、可解释（缓存/离线/已删除不混淆）。
3. 引入 `If-Match` + `Idempotency-Key` 的乐观并发与防重复提交；409/428/归档/删除都在 APP 内可读呈现，不自动重放。
4. 团队批注（只读团队/作者可改删/批量导入本机批注）与本地私有批注共存、权限与幂等正确。
5. 附件按 `attachmentsVersion` 失效、可清理、归档只读可用、supersede 不丢本地副本。
6. 标书项目记录 `source.accountId`（+ `snapshot`），默认不跨账号；已有项目打开零雷达网络。

### 1.2 非目标（与 contract-v1 §1.2 一致）

- 不做 P2 Customer Account / 商机阶段漏斗 / `stage` 写入 / 拆表。
- 不做 per-tender ACL / 共享改私有 / 可见性事件表；权限模型仍是整片雷达读权限（现状：`apps/desktop/electron/main/external-service-registration.ts:294-299` 注释说明客户端不做角色授权、服务端为准）。
- 不做离线写队列、本地/平台双真源、SSE/WebSocket 推送（contract §1.2）。
- 不做物理删除、TTL 清理、模糊 Account 归并、`source_retired`。
- 不做批注 `anchor`/`basedOn` 平台持久化。
- 不改现有 `/v1/tenders` 旧请求形状、`scope=mine` 语义、管理台信封。
- 不改资讯 UI（仅共享传输错误链升级）；不改管理台（桌面无 `/admin` 调用）。

### 1.3 兼容边界（旧客户端 / 旧服务端 / 旧本地数据）

| 场景 | 行为约定 | 依据/现状 |
|---|---|---|
| **旧客户端 0.1.7 访问新服务端** | 不传 `archiveState` 默认 `active`、不传 `If-Match` 不比较、不调用新端点；旧响应形状/旧字段/旧 `scope=mine`/404 语义保持不变。**显式行为变化（contract v1.1 §1.3/§8.2 最终口径，BLK-2 已裁定以旧写归档 409 TENDER_ARCHIVED 为准）**：(a) sweep 开启后归档行从默认列表消失（详情仍 200）；(b) 归档行上旧写接口/控制台写路径按写矩阵拒绝，**旧写归档无论是否带 `If-Match` 均返回 409 `TENDER_ARCHIVED`**（contract §1.3(b)/§8.2(b)；0.1.7 对 409 显示通用冲突文案不自动重试；控制台为平台信封 `data.errorCode=TENDER_ARCHIVED`）；(c) `clearAttachments`/`ReplaceEvidence` 不再硬删附件/证据行，改标 `superseded_at`（旧详情由服务端过滤不受影响；管理台同批更新）；(d) 时间线排序固定 `occurredAt DESC, id DESC`（旧 id 不变，仅排序/新增事件）；(e) `POST /v1/tenders/:id/status` 的 `note` 超 4000 字符 → 400（合法请求不变）；(f) `PATCH /api/v1/radar/admin/tenders/:id` 拒绝改归档列（400；归档走专用端点；控制台 status 词汇不变）。另：旧写接口（除 `analyses` 24h 幂等例外）**忽略 `Idempotency-Key`**（行为同现状）；旧请求只加不改、响应字段 additive | 契约 §1.3、§8.1–8.3、§8.2 行为变化表、§3.0-6（旧接口忽略 `Idempotency-Key`）；BLK-2 裁定：旧写归档 409 `TENDER_ARCHIVED` 优先于旧请求不返回归档错误 |
| **新桌面 0.1.8 访问旧服务端** | **能力探测走 `GET /v1/me` 的 `capabilities`（B12）**：无 `capabilities` 字段（旧服务端 200）→ legacy 模式；对象存在时四布尔逐位门控（`lifecycle=false` 禁用归档生命周期并视为旧/禁用并发（工具写不带 If-Match、不要求先 GET 详情）；`delta=false` 不调用 `/delta`、列表整页回退；`annotations=false` 隐藏团队批注入口并禁用对应 API；`writeIdempotency=false` 禁用需强制 key 的新批注写接口），不能只看字段存在；网络失败 → 保持上次已确认能力（首次未知时显示「正在确认平台能力…」，不发 delta/工具写）；**不调用 `/delta` 探测**（旧服务端 `/v1/tenders/delta` 会按 `:id` 返回 JSON 404 `NOT_FOUND`，不得误判为商机已删除/空列表）。legacy 行为：默认列表仍走 `GET /v1/tenders?limit=100` 整页替换；不写 sync state；不发 `If-Match`；附件键回退 `v<version>`；归档筛选与团队批注入口隐藏/禁用并给中性说明；写 409 走旧 `CONFLICT` 文案；旧接口忽略 `Idempotency-Key` | 现状 `load()` 整页替换 `apps/desktop/agents/tender-radar/surface/index.tsx:489-491`；附件键 `index.tsx:121-124`；旧 `CONFLICT` 文案 `api-client.ts:315`；旧服务端 `/v1/tenders/:id` 把 `delta` 当 id（`ARCH-REVIEW-RADAR-P1.md` B12） |
| **无 `If-Match`（旧接口 + legacy 模式）** | 旧接口不带 header 时保持旧并发规则；桌面在 lifecycle 模式下对旧接口有 revision 就带，legacy 无 revision 不带 | 契约 §3 通用约定、§3.1 #6–12；现状写 options 无 header 透传：`packages/connectors/src/tender-radar/types.ts:6-10`、`client.ts:392-409` |
| **无 `attachmentsVersion`** | 回退 `v<version>` 键（保持现状），`attachmentsVersion` 字段存在（哪怕 0）就优先用该值；不清旧缓存 | 契约 §2.1、§9.4；现状 `index.tsx:121-124,1353` |
| **无 `syncToken` / capabilities 缺 delta** | 不进入增量模式；legacy 列表整页替换；不创建/写 `radar_sync_state`；不显示「已同步」假状态；`/delta` 的 JSON 404 不得触发删除/空列表 | 旧客户端否定式：契约 §8.4 #1；本设计 §3.1；B12 |
| **旧本地数据** | `personal/store.json`（旧桶）既有条目（`manual/overlays/privacy/shared` 历史记录）：**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；因此旧 `personal/store.json` 字节可变；账号桶永不含 `shared`/`privacy`；旧 `project.json` 无 `accountId` 视为 `local`（登录后可在 APP 内认领到当前账号，§8）；旧附件缓存目录 `radar-cache/attachments/<tenderId>/...` 首次命中归属/迁移当前账号，legacy 读取不得跨账号复用，登出/切换清无归属旧路径 | 契约 @1f6e4d6fd §8.4#7/§9.1/§9.2、§9.14；现有 store 结构 `apps/desktop/electron/main/tender-radar-personal-store.ts:4,15-21`；旧 `cachedTenders` 清理 `:235-246`；BLOCK 14 |
| **旧 `Tender` 响应** | 不因缺 `revision/contentVersion/attachmentsVersion/archiveState/syncToken` 报错、清缓存或显示 0/空值；字段缺失与 null 分开（缺失=老服务端/不知道，null=平台明确无值） | 证据规则 `docs/design/evidence-rules.md:21-27`；契约 §2.1 `archivedAt/archiveReason` 始终出现可 null，`deadline` 缺省=null |
| **写请求 body / 旧接口幂等** | 新字段一律走 header（`If-Match`/`Idempotency-Key`）或新接口 body；旧接口 body 键集合保持现行白名单，不塞 `revision/ifMatch`；**旧接口忽略 `Idempotency-Key`（B4，analyses 24h 旧表例外）**，桌面旧写不依赖服务端去重、不自动重试 | 现状 `exactKeys`：`external-service-registration.ts:301-331`；契约 §8.4 #2；平台裁定 B4 |

### 1.4 现状缺口（本设计要改的实证，含 file:line）

| 缺口 | 现状证据 |
|---|---|
| 团队商机不落盘、每次整页替换 | `apps/desktop/agents/tender-radar/surface/index.tsx:141`（items 仅 useState）、`:489-491`（`listTenders({limit:100})` 后整页设值） |
| 失败时清空团队行、离线假象 | `index.tsx:495-508`（catch 里 `setItems([...local.manual])`、`setHasMore(false)`）；离线条 `radar-list.tsx:107` |
| 只有单游标 `nextCursor`，无 delta/同步状态 | `index.tsx:156-160`（`nextCursor/hasMore/loadEpochRef`）；`:514-534` `loadMore` |
| 无归档概念；Scope 仅 all/team/private | `apps/desktop/agents/tender-radar/surface/model.ts:7`；类型无 archived `packages/connectors/src/tender-radar/types.ts:118-120,217-239` |
| 服务端搜索仅 `tender.search` 工具；渲染层搜索纯本地 | 工具映射 `apps/desktop/electron/main/external-service-registration.ts:151-172`；本地搜索输入 `radar-list.tsx:128`、过滤 `model.ts:146-172` |
| 写 action 无 revision/If-Match；`status.note` 被白名单拒 | 白名单 `external-service-registration.ts:301-331`（`:308` 仅 `['status']`）；`UpdateTenderStatusInput.note?` `types.ts:397-400`；`writeRequest` 不透传 headers `client.ts:392-409` |
| 写错误码/`current` 在传输链被丢 | 主进程对 >=400 只造 `HTTP_ERROR`：`apps/desktop/electron/main/external-service.ts:762-782`；IPC 信封无 `current`：`apps/desktop/electron/preload/api-types.ts:100-101`；`api-client.ts:92-115` 枚举无新码、`:166-175` 丢弃 payload；`TenderRadarError` 无 `current`：`types.ts:63-85` |
| 连点仅靠 `busy` state（异步重渲染窗口可发两次） | `busy` 状态 `index.tsx:171`；`claim/status/feedback` 无同步 ref `:983-1006`；`export` `:869-884`；`share` `:1080-1097`；modal 确认 `:1569-1575` 先清 pendingWrite 再 `runWrite`；已有同步守卫仅 `submittingRef/cancelPendingRef` `:149-150` |
| 本地批注字段会被两层归一化丢掉 | `PersonalNote` `model.ts:53`；渲染层归一化只重建固定字段 `surface/personal-store.ts:123-146`；主进程 `cleanNotes` 同样 `tender-radar-personal-store.ts:208-223`；`CleanNotes` 拒绝联系人 `:212`、`setNotes` 二次拦截 `surface/personal-store.ts:273-275` |
| 附件缓存无索引/无清理/无账号前缀 | `index.tsx:121-124`（路径无账号、按 `item.version`）、`:1353-1373`（读缓存/2MB 写入，无失效/清理）；`radar-cache` 全仓仅此两处（`rg` 见 desktop-spike §4.1） |
| 项目 source 只有三字段且读取会丢扩展字段；判重扫全账号 | `ProjectSource` `apps/desktop/shared/bid-project/project-store.ts:48-53`；`normalizeSource` `:171-180`；主进程 `sourceTag` `chat-session-titles.ts:170-183`；`bidImportLookup` 扫描该 profile 全部 session `ipc.ts:3449-3475`；项目列表缓存全局 key `project-list-cache.ts:26` |
| 弹窗/反馈已有共享实现，但雷达仍保留独立 toast/流内 banner | 唯一口径 `DESIGN.md:100-135`、`apps/desktop/shared/feedback/index.tsx:1-36`；`ConfirmModal` `components/radar-forms.tsx:87-89`；雷达私有 `RadarToast` `components/radar-toast.tsx:6-28`；`state-banner` 无关闭 `radar-detail.tsx:40`、`radar-list.tsx:107-108` |
| 平台 userId 只在主进程、无生产调用方 | `platform-session.ts:471-473`；`status()` 无 userId `:306-334`；preload 类型 `api-types.ts:584-618` |
| 隐私账本与会话隔离按 OS principal、登出不清理 | `external-service-registration.ts:24-25,57-81`；`platform-session.ts:848-890`（只清票/settings）；`runtime.ts:455`（OS 用户名 principal）；`ipc.ts:333-352` |
| 文案与事实矛盾 | `apps/desktop/src/shell/PlatformSection.tsx:304,308`；`radar-detail.tsx:741`；实际缓存 `index.tsx:1353-1373` |
| 时间线 normalize 只认旧 kind 白名单，会吞新事件 | `packages/connectors/src/tender-radar/normalize.ts:15,233-257`；`types.ts:293-310` |

---

## 2. 本地数据模型与迁移

### 2.1 分层与理由

| 层 | 位置 | 存什么 | 为什么在这里 |
|---|---|---|---|
| Electron main（新 `RadarLifecycleService`） | 进程内服务 + IPC/local actions | 账号边界、同步协调、delta 页循环、token 提交、写后缓存回填、附件缓存索引清理、跨窗口事件 | 平台 userId/票/keyring 只在主进程（`platform-session.ts:471-473,33`；`runtime.ts:293`）；渲染层拿不到 userId（`api-types.ts:584-618`）；同步要跨雷达面板卸载与多窗口存活；网络头 `authorization/idempotency-key` 由主进程组装（`external-service.ts:617-620`） |
| 主进程 SQLite `<dataDir>/radar-lifecycle.db` | `%LOCALAPPDATA%/SparkiiDesktop/data`（`paths.ts:11-18`；`main/index.ts:239` `SPARKII_DATA_DIR` 可覆盖） | 团队商机快照、revision/归档字段、每窗口 syncToken、tombstone、团队批注缓存、附件缓存索引 | 云缓存是可重建数据，量级是 500+ 商机×字段+批注；需要按 revision/archiveState 查询、事务交换 generation、容量清理；仓库已有 `better-sqlite3` 用法（`runtime.ts:274-275`；`chat-session-store.ts:1-2`）；避免 `agent-data` 单文件 8MB 上限与逐文件递归删除（desktop-spike §3.3/§4.2） |
| agent-data（用户数据） | `<dataDir>/agent-data/tender-radar/<principal=OS用户>/personal/`（`agent-data-service.ts:88-105`；`ipc.ts:333-352`；`runtime.ts:455`） | 旧桶 `store.json`（`manual/shared/overlays/privacy/privacyRevision/privacyState/isolatedSessions`）；新账号桶 `accounts/<accountKey>/store.json`（`manual/overlays/annotationDrafts`；**schema 不含 `shared`/`privacy`、不复制旧桶 `shared`**）；`account-migration.json`；本机手动附件 | 用户创作数据必须跨缓存重建/账号切换离线保留；沿用现有 `AgentDataService.mutate` 原子写与审计/fenced 保护（`tender-radar-personal-store.ts:240-252`；`agent-data-service.ts:165-173`）；`privacyRevision` 被会话守卫读取（`external-service-registration.ts:38-49`）不能按账号重置；旧 `shared` 留旧桶不迁移；**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**（M-1 限定） |
| agent-data（附件字节） | `<dataDir>/agent-data/tender-radar/<principal>/radar-cache/accounts/<accountKey>/attachments/<tenderId>/v<attachmentsVersion>/<attId>.<ext>` | 团队附件字节（≤2MB 现有上限：`index.tsx:1366`） | 现有缓存已在 agent-data（`index.tsx:1353-1373`）；账号级根目录使相对键 `<tenderId>/v<attachmentsVersion>/<attId>.<ext>` 与契约字面一致（BLOCK 14）；沿用 fenced 读写，主进程新增索引/清理调用 `agentDataDelete`（`ipc.ts:403-410`） |
| 渲染层内存 | 现有 React state（`index.tsx:141-179`） | 当前列表投影、选中项、筛选/搜索态、弹窗、编辑缓冲 | 临时 UI 态；不把同步真相放渲染层，避免重挂丢失/多窗口不一致 |

### 2.2 主进程 SQLite 表与索引（schema v1）

```sql
-- 同步状态：按契约 §6.2 的桶键；桌面 P1 只维护 archive_state='all', include_reject=0
CREATE TABLE radar_sync_state (
  account_key     TEXT NOT NULL,              -- platformUserId | 'local'
  archive_state   TEXT NOT NULL,              -- 'active' | 'archived' | 'all'
  include_reject  INTEGER NOT NULL DEFAULT 0,
  sync_token      TEXT,                       -- opaque；仅 hasMore=false 时写
  stage_cursor    TEXT,                       -- 仅本次多页循环的内存/崩溃恢复用（不当作 token 持久语义）
  last_synced_at  INTEGER,                    -- epoch ms
  last_full_sync_at INTEGER,
  last_error_code TEXT,
  last_error_at   INTEGER,
  rebuilding      INTEGER NOT NULL DEFAULT 0,
  generation      INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (account_key, archive_state, include_reject)
);

CREATE TABLE radar_tender (
  account_key         TEXT NOT NULL,
  id                  TEXT NOT NULL,
  revision            INTEGER NOT NULL,
  detail_revision     INTEGER,                -- 完整详情 payload 对应的 revision；NULL=仅列表/delta/写回填的不可信详情（BLOCK 1）
  content_version     INTEGER,
  attachments_version INTEGER,
  archive_state       TEXT NOT NULL,          -- active | archived
  archived_at         TEXT,                   -- RFC3339 | NULL
  archive_reason      TEXT,                   -- deadline_passed | manual | NULL
  title               TEXT NOT NULL,
  buyer               TEXT,
  deadline            TEXT,
  updated_at          TEXT,
  payload_json        TEXT NOT NULL,          -- 原始 Tender JSON（详情完整 or 列表项）；完整度由 detail_revision 标记
  fetched_at          INTEGER NOT NULL,
  hidden              INTEGER NOT NULL DEFAULT 0,   -- band_reject 等默认隐藏
  hidden_reason       TEXT,
  generation          INTEGER NOT NULL,
  PRIMARY KEY (account_key, id)
);
CREATE INDEX idx_radar_tender_rev     ON radar_tender(account_key, revision);
CREATE INDEX idx_radar_tender_archive ON radar_tender(account_key, archive_state, hidden);
CREATE INDEX idx_radar_tender_updated ON radar_tender(account_key, updated_at DESC);

-- 删除/排除/隐藏 tombstone：不属于用户数据桶，属可重建的云端元数据缓存，保留最小说明，支持「不静默消失」
CREATE TABLE radar_tender_removed (
  account_key  TEXT NOT NULL,
  id           TEXT NOT NULL,
  reason       TEXT NOT NULL,                 -- deleted|excluded|archived|unarchived|band_reject|unknown
  revision     INTEGER NOT NULL,
  last_title   TEXT,
  removed_at   INTEGER NOT NULL,
  acknowledged INTEGER NOT NULL DEFAULT 0,    -- 用户已查看移除提示
  PRIMARY KEY (account_key, id)
);
CREATE INDEX idx_radar_removed_time ON radar_tender_removed(account_key, removed_at DESC);

-- 团队批注缓存（按 tender 拉取；不替代平台真源）
CREATE TABLE radar_annotation_cache (
  account_key     TEXT NOT NULL,
  tender_id       TEXT NOT NULL,
  id              TEXT NOT NULL,
  author_id       TEXT NOT NULL,
  author_name     TEXT NOT NULL,
  body            TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  edited_at       TEXT,
  source          TEXT NOT NULL,              -- platform | local
  can_edit        INTEGER NOT NULL,
  tender_revision INTEGER,                    -- 拉取这批批注时看到的父行 revision；分页截断/不完整时为 NULL（不可标完整）
  fetched_at      INTEGER NOT NULL,
  PRIMARY KEY (account_key, id)
);
CREATE INDEX idx_radar_ann_tender ON radar_annotation_cache(account_key, tender_id, created_at DESC, id DESC);

-- 附件缓存索引（字节仍在 agent-data，主进程负责清理与历史可读判定）
CREATE TABLE radar_attachment_cache (
  account_key         TEXT NOT NULL,
  tender_id           TEXT NOT NULL,
  attachment_id       TEXT NOT NULL,
  attachments_version INTEGER NOT NULL,       -- 兼容回退时存 -1 表示 legacy v<version> 键
  path                TEXT NOT NULL,          -- 相对 agent-data 的键：radar-cache/accounts/<accountKey>/attachments/<tenderId>/v<ver>/<attId>.<ext>
  name                TEXT NOT NULL,
  content_type        TEXT NOT NULL,
  size_bytes          INTEGER NOT NULL,
  downloaded_at       INTEGER NOT NULL,
  last_access_at      INTEGER NOT NULL,
  superseded          INTEGER NOT NULL DEFAULT 0, -- 平台当前 attachments[] 已不含该附件
  archived_owner      INTEGER NOT NULL DEFAULT 0, -- 所属商机归档时置 1；低优先级，仅在活跃清完/超归档配额时清理（BLOCK 9）
  PRIMARY KEY (account_key, tender_id, attachment_id, attachments_version)
);
CREATE INDEX idx_radar_att_lru    ON radar_attachment_cache(account_key, archived_owner, last_access_at);
CREATE INDEX idx_radar_att_tender ON radar_attachment_cache(account_key, tender_id);

CREATE TABLE radar_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); -- schema_version=1 等
```

> 注释：`radar_tender.payload_json` 只存平台 `Tender` 列表/详情原始 JSON，不存本机批注、草稿、联系人；**只有 `detail_revision == revision` 才能认为 `payload_json` 是完整详情**（列表/delta upsert、非完整写回填、409/428 `current` 合并均将 `detail_revision=NULL`；仅详情 200 写入时写 `detail_revision=响应 revision`）。`hidden` 用于 `band_reject` removed（行仍保留，恢复为 item 时置 0 + 清 tombstone）；`deleted/excluded` 行从 `radar_tender` 删除并进 `radar_tender_removed`（仅对本地已存在行；同时按 §7 清该商机附件缓存）。所有缓存表按 `account_key` 隔离（`'local'` 仅用于无票/未登录；有票身份未确认时无 account_key，不写入）；`radar_tender_removed.last_title` 只来自本机已缓存行，unknown id 不伪造标题（契约 §6.5 要求未知名幂等忽略）。

### 2.3 账号身份、用户数据分桶与 `personal.*` 路由（agent-data）

**目录布局（旧桶：**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；因此字节可变）：**

```text
<dataDir>/agent-data/tender-radar/<principal=OS用户名>/
  personal/store.json                         # 旧桶 = 'local'（**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 shared 记录）；**允许在旧桶新增 shared 条目，以及 archiveShared/认领/contact.delete 等现有功能对旧桶 shared 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；shared/privacy 唯一所在）
  personal/account-migration.json             # {decidedFor, at, decision, fromStoreAt}
  personal/accounts/<accountKey>/store.json   # 账号桶（manual/overlays/annotationDrafts；无 shared/privacy）
  personal/attachments/...                    # 本机手动附件（随所属桶保存）
  privacy/epoch.json, privacy/sessions/*.json # OS principal；不按账号重置（契约 §9.1、§8.4 #7）
  radar-cache/accounts/<accountKey>/attachments/... # 团队附件字节（BLOCK 14，§7）
  radar-cache/attachments/...                 # 仅旧无账号路径（首次命中归属/迁移当前账号，登出/切换清理）
```

**账号身份（BLOCK 2，禁止 `platformUserId ?? 'local'` 兜底）**：

- 登录/bootstrap 成功时，主进程将 `platformUserId`（非密钥，`user.id` 限 128 字符）持久化到 `settings.json` 的 `platform.userId`（同步更新 `settings.ts:54-70` 白名单注释/单测）或 `StoredSession.userId`（二选一，推荐 `settings.platform.userId`，与 `baseUrl/email/lastLoginAt` 同层非密钥）；票仍在 keyring。**userId 必须与当前票/会话代际绑定（N3）**：主进程维护内存 `authGeneration`（每次登录、换票、handleAuthFailure、登出递增）与持久化 `platform.userIdBinding`（记录写入 userId 时的会话代际/非密钥票标识，不存 token 明文）；登录响应若含 `user.id`，在同一原子写中写新票 + 新 `{userId, userIdBinding}`；若响应不含 `user.id`，**在新票落盘前先清除旧 `platform.userId` 与绑定**（bootstrap 失败时保持 `unconfirmed`，绝不把旧 userId 绑到新票）；`handleAuthFailure`/登出/换票（含账号切换；同会话 refresh 若响应无 `user.id` 也按清除处理）同步清除绑定；bootstrap 成功写/重绑当前代际 userId。
- `resolveAccount()` 唯一入口（主进程）：
  1. 内存平台模型 `model.user.id` 存在且属于当前 `authGeneration` → `{state:'confirmed', accountKey: userId}`；
  2. 有有效票（`stored`/keyring 有票）且持久化 `platform.userId` 的 `userIdBinding` **与当前票/会话代际匹配**（离线重启须校验绑定；不匹配视为无 userId） → `{state:'confirmed', accountKey: persistedUserId}`（用于离线重启/bootstrap 失败/degraded；**绝不回退 `'local'`**）；
  3. 有有效票但无任何 userId（旧客户端升级后尚未成功 bootstrap/首次离线启动） → `{state:'unconfirmed'}`，**无 accountKey**；不读写任何账号桶/云缓存/`radar_tender`/附件索引；项目导入、工具写、批注写、手动商机/草稿写均拒绝并返回 `IDENTITY_UNCONFIRMED`（文案 `当前账号尚未确认，请联网后重试`）；列表显示固定状态 `正在确认账号…`（不展示旧 local 桶冒充当前账号）；
  4. 无票且状态为 `loggedOut`/从未登录 → `{state:'local', accountKey:'local'}`（仅此情况使用 `'local'`）。
- 离线重启有票：用持久化 userId 读同一账号缓存（只读可看）；bootstrap 失败（degraded）不写 local 桶、不切换账号；网络恢复 bootstrap 成功后仍读写同一 accountKey；若持久化 userId 与 bootstrap `user.id` 不一致（换号未登出异常），按 §3.8 账号切换清旧账号缓存再切新账号。
- 渲染层不获取平台 userId；所有需要账号键的操作由主进程解析并回传 `accountKey` 状态元信息（不含 userId 原文）。

**为什么每账号独立文件**：旧 `parseLocalStore` 只重建固定顶层字段（`tender-radar-personal-store.ts:102-143`）与渲染层 `normalize`（`surface/personal-store.ts:123-146`）会在旧版本回退写盘时丢未知顶层键；独立文件避免旧客户端覆盖账号桶，也避开单文件 8MB 上限（契约 §9.1 允许新桶路径）。

**数据归属与 `personal.*` 路由（BLOCK 3）**：

| 数据 | 存储文件 | 说明 |
|---|---|---|
| 账号桶 `manual` / `overlays` / `annotationDrafts` | `personal/accounts/<accountKey>/store.json`；`accountKey='local'` 时即旧桶 `personal/store.json` | 按账号隔离；不复制旧桶 `manual/overlays` 到账号桶（除非用户迁移确认时显式复制批注/manual）；账号桶 schema **不含 `shared`/`privacy`** |
| 旧桶 `shared`（含密封联系人 ref、`privateId` 映射、批注 sidecar） | 仅旧桶 `personal/store.json` | **永不复制进账号桶；迁移/账号切换本身不改动旧条目（不自动迁移、不整体删除、不重写既有 `shared` 记录）；允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；写操作只落旧桶 `shared`；任何账号清理/重建不动它；合并视图只对旧桶 `shared` 做只读呈现（不在合并视图写） |
| `privacy` / `privacyRevision` / `privacyState` / `isolatedSessions` | 仅旧桶 `personal/store.json` 顶层 | OS principal 级；不按账号重置；会话隔离守卫读取路径不变（`external-service-registration.ts:38-49`） |
| `personal.load` 返回合并视图 | 只读聚合（不写盘） | = 当前账号桶 `{manual, overlays, annotationDrafts}` + 旧桶 `{shared, privacy, privacyRevision, privacyState, isolatedSessions}`（`accountKey='local'` 时同一份旧桶）。账号桶文件内不存在 `shared`/`privacy` 字段；即使旧文件里有也忽略不读；旧 `shared` 在合并视图只读呈现（`personal.load` 只读不写盘；旧桶 `shared` 的写只走 §2.3 路由表：新增 `shared` 条目及 `archiveShared`/认领/`contact.delete` 定向写入/更新/清除联系人引用）；无「将旧 shared 复制/认领进账号桶」流程 |

**主进程写 action 路由表（全部 `personal.*` 与草稿 action 按数据归属落文件）**：

| action | 读/写文件 | 规则 |
|---|---|---|
| `personal.load` / `personal.notes.get`（本地工具） | 合并视图/当前桶 | 只读；返回上述合并视图 |
| `personal.manual.save` / `personal.status` / `personal.contact.delete`（manual 部分） | 当前账号桶（或 local 桶） | 手动商机按账号隔离；`contact.delete` 先删当前桶 manual 的 sealed refs，再删旧桶 shared 的 refs（两边都扫，命中的同一 principal sealed ref 去重后删） |
| `personal.notes.set` / `personal.notes.save`（模型工具） | 当前账号桶（或 local 桶） | `overlays` 落当前桶；`PersonalNote` additive 字段两层归一化放行；仍 `containsContactData` 拦截 |
| `radar.annotation.draft.save` / `radar.annotation.draft.delete` | 当前账号桶（或 local 桶） | 见 §2.4/§6.6 校验与原子规则；身份 unconfirmed 拒绝 |
| `personal.archive`（`archiveShared`） | **跨两文件但 `shared` 只写旧桶**：旧桶写 `shared` + 当前桶删 `manual` 并移动 `overlays` | 顺序：① 校验当前桶 manual 存在；② 旧桶 `mutate` 幂等写入 `shared`（key privateId+tenderId）；③ 当前桶 `mutate` 删除 manual、把 `overlays[privateId]` 合并到 `overlays[tenderId]`；②成功③失败时重试可幂等完成（旧桶记录已存在、manual 仍在），不丢数据；**绝不往账号桶写 `shared`**；`accountKey='local'` 时两文件即同一旧桶 |
| `personal.contact.delete` | 旧桶 `shared` + 当前账号桶 `manual` | sealed ref 清理后同步移除旧桶 shared 的 `contact`/记录引用和当前桶 manual 引用；任一文件失败不静默，返回错误并保留未删部分，UI 可重试 |
| `personal.privacy.prepare` / `commit` / `recover` | 仅旧桶顶层 | 不按账号重置；会话隔离守卫行为不变 |
| `personal.load` 的 shared 读取 | 仅旧桶 | 只读合并呈现旧桶 `shared`；账号切换后旧 `shared` 仍只读可读；**两账号不串 `shared` = 账号桶不含 shared、不产生第二份 shared 副本、账号 A 的 manual/overlays/drafts 不进入账号 B 视图**；`shared` 写入只经旧桶写 action（`personal.archive`/`personal.contact.delete` 等，含契约所列 `archiveShared`/认领/`contact.delete` 旧功能；不产生账号桶副本） |

**迁移与旧桶**：

- **旧桶归属（M-1 限定 / contract @1f6e4d6fd §8.4#7、§9.1、§9.2（PR #76 已合并））**：旧 `personal/store.json` 保持为 `local` 桶，不删除不移动；**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；账号桶 schema 永不含 `shared`/`privacy`；合并视图只读呈现旧桶 `shared`；旧 `personal/store.json` 的既有 `shared`/`privacy` 记录不因迁移/切换被自动迁移、整体删除或重写；`privacy` 不因账号写操作改变；允许的旧桶 `shared` 定向写不产生账号桶副本。
- **首次登录 APP 内迁移确认**（契约 §8.4 #7、§9.1；禁止原生弹窗）：登录成功且旧桶存在 `overlays` 或 `manual` 且 `account-migration.json` 无当前 `decidedFor` 时弹一次 `ConfirmModal`（`radar-forms.tsx:87-89`/`shared/feedback`）：
  - 文案：`这台电脑上有 {N} 条本机批注、{M} 条手动商机。要把它们复制到当前账号 {email} 吗？原数据仍保留在本机，复制失败不会删除原数据。`
  - 选项：主按钮 `归属到当前账号`（**只复制** `manual`/`overlays`/`annotationDrafts` 到 `accounts/<accountKey>/store.json`，**不复制** `shared`/`privacy`；**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**（仅经 §2.3 路由，不因本迁移按钮触发）；**本按钮不发导入请求**；复制成功后若有可导入批注，自动打开独立的 §6.4 导入确认模态，由用户点 `导入到团队` 才发请求，取消/`仅保留本机` 不发）；次按钮 `仅本机保留`（不复制；账号桶初始为空；旧桶仍只在 `local` 视图/认领入口读取）。
  - 关闭/Esc 视为未决定：不写 `decidedFor`，下次再问；点击后写 `account-migration.json` `{decidedFor, at, decision:'claim_to_account'|'local_only'}`；旧桶为空直接写 `'empty'`。复制失败保留旧桶、不写 `decidedFor`，常驻错误卡 `复制失败，本机数据未变` + `重试`。
- **账号桶字段（归一化放行清单，含 BLOCK 15）**：
  - `manual`, `overlays`, `annotationDrafts`；`shared`/`privacy`/`isolatedSessions` 仅旧桶（账号桶 schema 不含，读到也忽略）。
  - `annotationDrafts`: `Record<tenderId, { annotationId?: string; body: string; updatedAt: string; baseRevision: number }>`：必须加入主进程 `LocalStore`/`parseLocalStore`、`cleanNotes` 同级校验器 `cleanAnnotationDrafts`、渲染层 `PersonalStoreData` 类型与 `normalize`，以及 `personal.load`/所有写 action 的保留清单。校验规则：键 `tenderId` 满足 `safeLocalId`（不合法整条丢弃）；`body` 字符串**先 `trim()` 去首尾空白，再对 trim 后结果计 Unicode 码点数 1..20000 且 UTF-8 字节数 ≤80000**（trim 后空串视为删除该草稿，不落盘；非空时保存 trim 后正文）；`baseRevision` 非负安全整数（缺省 0）；`updatedAt` 字符串 RFC3339（不合法丢弃该条）；`annotationId` 若存在须 safe id；最多 1000 条（超限拒绝写并返回 `INVALID_ARGS`）；沿用隐私拦截 `containsContactData(body)`（与 `personal.notes.set` 一致，命中返回 `CONTACT_DATA_DENIED`，保留旧草稿不变）。原子保存：`radar.annotation.draft.save` 在主进程 `personal.mutate(当前桶)` 内一次事务 upsert 单键（`tenderId` 为键，同键覆盖），返回合并视图；`radar.annotation.draft.delete` 一次事务删键；两个 action 在 `identity_unconfirmed` 时拒绝。
  - `PersonalNote` 扩展（可选 additive，旧记录无字段照常读）：`platformNoteId?: string`、`syncState?: 'local'|'imported'|'skipped'`、`skipReason?: string`、`importedAt?: string`；`anchor?`/`basedOn` 保留本地。渲染层 `surface/personal-store.ts:123-146` 与主进程 `tender-radar-personal-store.ts:208-223` 必须同时放行 `annotationDrafts` 与上述字段。
- **视图快照清理**：`TenderRadarViewSnapshots` 在账号切换/登出时 `clearPrincipal`（`tender-radar-local-actions.ts:120`；TTL/上限 `tender-radar-view-snapshot.ts:60-62`）。
- **验收断言（BLOCK 3/15，按 contract §9.1（M-1））**：账号切换后旧 `shared` 在合并视图只读可读；**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；账号桶文件永不含 `shared`/`privacy` 字段（即使旧文件有也忽略）；不存在将旧 shared 复制/认领进账号桶的流程；账号 A 的 `manual/overlays/annotationDrafts` 不出现在账号 B 视图（B 仅见旧桶 shared 只读）；`privacyRevision/privacyState` 在切换/登出后不变；草稿 save→重新 load→仍在→发布成功删除；非法草稿字段不落盘且旧值不变；含联系人草稿被拒且旧草稿不变。

### 2.4 批注本地存储与草稿

| 数据 | 位置 | 说明 |
|---|---|---|
| 本机私有批注 | 旧桶/账号桶 `overlays`（`Record<tenderId, PersonalNote[]>`） | 现有 `model.ts:53-60`；新字段 additive（§2.3）；仅本机可见，`containsContactData` 仍拦截（`surface/personal-store.ts:273-275`；`tender-radar-personal-store.ts:212`） |
| 团队批注缓存 | 主进程 SQLite `radar_annotation_cache` | 从 `GET /v1/tenders/:id/annotations` 拉取，记录 `tender_revision`；只作展示与离线只读，不是真源 |
| 批注草稿 | 当前账号桶（或 local 桶）`annotationDrafts[tenderId]` | 输入后 400ms 去抖保存；`radar.annotation.draft.save` 主进程 `personal.mutate` 原子 UPSERT；成功发布/保存后 `draft.delete`；失败/冲突/离线保留；账号切换按桶隔离；缓存重建不触碰；字段校验与 `containsContactData` 隐私拦截、**先 trim 后计** Unicode 码点 1..20000 且 UTF-8 ≤80000 字节（§2.3、§6.6） |
| 导入映射 | `PersonalNote.platformNoteId/syncState/skipReason/importedAt` | 落在用户桶；批注正文 `createdAt` 保留原值；`sourceLocalId = note.id` 不改写 |

- 旧 OS 桶 `shared` 中的批注 sidecar 属旧桶既有条目：**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；登出同样不改动旧条目；旧 `personal/store.json` 字节可变；账号桶 schema 永不含 `shared`/`privacy`，`personal.load` 合并视图只读呈现旧桶 `shared`；账号桶 `overlays`/`annotationDrafts` 按账号隔离。

### 2.5 附件缓存目录与索引

- 新键（账号级根，BLOCK 14）：`radar-cache/accounts/<accountKey>/attachments/<tenderId>/v<attachmentsVersion>/<attId>.<ext>`；**相对于账号根 `radar-cache/accounts/<accountKey>/attachments/` 的键就是契约冻结字面 `<tenderId>/v<attachmentsVersion>/<attId>.<ext>`**（契约 §2.1）。
- 回退键（缺 `attachmentsVersion`）：`radar-cache/accounts/<accountKey>/attachments/<tenderId>/v<version>/<attId>.<ext>`。
- 旧无账号路径 `radar-cache/attachments/<tenderId>/v<version>/...` 仅作为一次性迁移来源：在已确认账号下首次命中时把字节归属/迁移到当前账号根（并删除旧键）；身份未确认时不读取；legacy 下也不得跨账号复用；登出/切换清掉所有无归属旧路径（§7.2）。
- 元数据索引在 `radar_attachment_cache`（§2.2），字节仍在 agent-data（fenced + 审计）；清理通过主进程调用 agent-data delete，不让渲染层遍历文件。

### 2.6 标书项目 `source.accountId` / `snapshot`（owner 已拍板：平台账号资产；详见 §8）

- 归属/认领只适用于 `source?.kind === 'tender-radar'` 的雷达导入项目；无 `source` 的手动/历史项目不参与账号过滤、不列入未归属认领入口（§8.2/§8.4）。
- `ProjectSource`（`apps/desktop/shared/bid-project/project-store.ts:48-53`）扩展：`accountId?: string`、`snapshot?: { title: string; buyer?: string; deadline?: string; contentVersion?: number; fetchedAt: number }`（**contract v1.1 §9.15 冻结**：`fetchedAt` epoch ms；`deadline` RFC3339 带偏移，空值省略/null 由桌面归一化统一；`buyer` 取原始 purchaser；`contentVersion` 为公告内容版本；`title` 原值不截断；旧项目缺字段/非法值按缺失处理，不编造；平台不解析/校验/回传）。
- 读取归一化 `normalizeSource`（`:171-180`）与主进程 `sourceTag`（`chat-session-titles.ts:170-183`）必须保留两字段（round-trip）；缺 `accountId` 的有效归属为 `'local'`（待认领）。
- `project.json` 继续存 `<documents>/Sparkii/workspaces/bid-writing/<workspaceKey>/project.json`（`apps/desktop/electron/main/workspace.ts:36-45`）；旧文件不自动改写，只有用户确认认领才原子写 `accountId`（§8.4）。

### 2.7 迁移步骤（按顺序，幂等）

1. **建库/建表**：主进程启动时 `CREATE TABLE IF NOT EXISTS ...`（§2.2），`radar_meta.schema_version=1`。当前仓库无持久化团队商机缓存（`index.tsx:141`），所以无旧云缓存迁移。
2. **账号桶初始化**：首次以某 `accountKey` 活跃时确保 `personal/accounts/<accountKey>/`；**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**（按 §2.3 路由表执行；登出同样不改动旧条目）；落 `account-migration.json` 由首次登录流程写（§2.3）。
3. **归一化放行（BLOCK 15）**：先扩展 `PersonalNote`/`cleanNotes`/`LocalStore`/`parseLocalStore`/`normalize` 放行 `annotationDrafts`（校验器）与 `PersonalNote` additive 字段（§2.3）——**必须早于任何草稿/导入写字段**，否则字段落盘后被下一次读取丢弃。
4. **项目字段放行**：扩展 `ProjectSource`/`normalizeSource`/`sourceTag` 保留 `accountId/snapshot`；旧项目读为 `local`，不重写文件（§8）。
5. **附件迁移**（§7.2）：新账号根键优先；缺 `attachmentsVersion` 走账号根回退键；旧无账号路径 `radar-cache/attachments/<tenderId>/...` 仅首次命中时归属/迁移到当前账号根并删除旧键；身份未确认时不读；登出/切换清无归属旧路径。
6. **旧 `cachedTenders`**：已由现有读取逻辑一次性删除（`tender-radar-personal-store.ts:235-246`），无需额外迁移。
7. **首次登录/能力探测**：登录/启动后先解析账号身份（§2.3，含 userId 代际绑定）并调 `GET /v1/me` 确认 capabilities（§0.2 表 #1）；确认前不创建云缓存/不写任何桶；登录响应含 `user.id` 时 `platform.userId` 与票原子写入，无 `user.id` 则新票落盘前先清旧 userId（N3）。
8. **回滚**：关闭新功能只影响新读取路径；不清旧桶；不删 `project.json`；`radar-lifecycle.db` 可整文件删除重建（丢的只是可重建云缓存）。

---

## 3. 同步机制

### 3.1 同步桶与 token 选择

- 契约 §6.2 要求客户端按 `(platformUserId, archiveState, includeReject)` 分桶；窗口切换必须用各自 token，否则服务端判 `SYNC_TOKEN_INVALID`（contract §6.1）。
- **账号桶键必须先由主进程 `resolveAccount()` 确认（BLOCK 2）**：`confirmed` 才有 `accountKey = platformUserId`；有票但 `unconfirmed` 时无桶键、不得同步写库/写缓存（仅显示 `正在确认账号…`，等 bootstrap 成功）；`local` 仅在无票 loggedOut 时使用。
- **桌面 P1 采用单桶 `(accountKey, archiveState='all', includeReject=0)`** 维护完整本地集（已定：平台确认单桶 `archiveState=all` 合法）：
  - `all` = active ∪ archived、绝不含 excluded（contract §3.1#1）；归档/恢复在 `all` 窗口里是 item 更新而不是 removed（`removed` 的 `archived`/`unarchived` 单桶下不发生，§3.4 保留供未来多桶窗口），本地列表 `活跃`/`已归档`/`全部（含归档）` 直接用本地过滤，切换零网络。
  - `includeReject=0` 与现状默认列表一致（现状团队列表不显示 reject；平台默认排除，desktop-spike §1.3）。`band_reject` 变化仍按 removed 处理（§3.4）。
  - 若后续要独立 `archived` 窗口 token（例如只为归档页增量），再按契约桶键新增行，不改变现有表结构。
- `syncToken`/`nextCursor` 都是 opaque（契约 §6.1），主进程**只存/只回传，不解析、不比较大小**。

### 3.2 触发时机、节流与并发

| 触发 | 行为 | 论证/参数 |
|---|---|---|
| 雷达面板挂载/启动 | 先解析账号身份（§2.3）+ `GET /v1/me` capabilities（§0.2 表 #1）；确认 lifecycle 且账号 confirmed 后立即展示主进程缓存快照（本地 action 查询 SQLite，0 网络），随后触发一次 delta（若该账号有 token 或首次全量）；身份 unconfirmed/capability 未知时显示「正在确认账号/平台能力…」且不发 delta | 满足「打开即见、离线可用」；修旧服务端 JSON 404 误判（B12）；现状每次挂载都网络整页拉取（`index.tsx:464-513`） |
| 应用回到前台 / 窗口可见（`visibilitychange` + 主进程窗口 focus/browser-window-focus） | 仅当 `now - last_synced_at >= FOREGROUND_STALE_MS(60_000)` 且窗口可见、已登录、非重建中时触发 delta | 限流避免切窗口/切面板风暴；契约无推送（§1.2），前台补拉是最低延迟手段 |
| 手动刷新按钮 | 强制 delta（跳过 60s 冷却）；若已有同步在飞则**复用同一 Promise**（不另发请求），按钮显示 `同步中…` disabled | 双击/连点刷新只产生 1 次同步；结果成功/失败给 toast/状态条 |
| 定时器（仅窗口可见 + live + lifecycle 模式） | 每 `SYNC_INTERVAL_MS(5*60_000)` 触发一次 delta；窗口隐藏/离线/403/重建中暂停 | 平台变更频率低（归档 sweep 每日、人工写少），无 SSE；5 分钟刷新比现状只靠手动/重挂更及时，又不做秒级轮询；常量便于按生产数据调整（待数据量补核） |
| 用户写成功 | 不触发额外 delta；用写响应最新 `revision` 直接更新缓存行并广播；若响应缺字段（legacy）走详情刷新 | 自己写的变更已在回包里（契约 §3 通用约定）；避免写后立刻拉全量 |
| 建连恢复（从离线转在线） | 若距上次同步 ≥ 60s 触发自动重试一次（退避状态重置） | 断网恢复不自动狂刷；失败状态保留可手动重试 |

并发与幂等：

- 主进程 `RadarSyncCoordinator` 维护 `Map<accountKey, Promise<SyncResult>>` 单飞；同账号并发触发 join 同一 Promise（**刷新在飞窗口内无论点多少次，实际 delta 请求序列严格为 1 次**；完成后下一次手动刷新才发新一次）；不同账号互斥由当前活动账号切换 epoch 取消旧任务（见 §3.8）。
- 自动触发冷却：`lastAutoTriggerAt` 30s 内不重复自动触发（手动强制不受限但 join 在飞 Promise）。
- 页面级 epoch：主进程每次同步开始递增 `runEpoch` 并随结果广播；渲染层丢弃旧 epoch/旧账号的响应，不写回当前列表（复用现有 `loadEpochRef` 思路：`index.tsx:158,466`）。
- 写与同步竞态：写成功回填缓存时比较 `revision`，仅当响应 `revision >= 缓存 revision` 才覆盖；delta item 同理（`upsert ... WHERE excluded.revision <= new.revision`）。新增/删除 tombstone 也按 revision 判新旧。

### 3.3 delta 分页与 token 提交时机

主进程同步一次「drain」流程（契约 §6.2）：

1. 取桶状态 `syncState = {syncToken, rebuilding, generation}`；**若 `rebuilding=1`（上次首次全量中途失败/重启）不得当完整缓存展示，直接重新走首次全量**；读接口只返回 `rebuilding=0` 且 `generation == sync_state.generation` 的已提交行（BLOCK 6）。**首次全量开始即清场旧行（不保留旧 generation 云端缓存作离线兜底）：重建期间本次会话可看旧内存快照，重启后无内存快照且数据库无旧完整行，不展示 partial/旧行。**
2. 首请求：
   - 首次全量（`syncToken` 为空或 `rebuilding=1`）：先在一个事务里持久化目标 generation 并在同一事务清场（BLOCK 6）：`newGen = sync_state.generation + 1`；`UPDATE radar_sync_state SET generation=newGen, rebuilding=1, sync_token=NULL, last_error_code=NULL`；`DELETE FROM radar_tender WHERE account_key=?`（清掉旧 committed/partial/幽灵行；**不保留旧 generation 行**）；清 `radar_annotation_cache`/`radar_tender_removed` 该账号行（首次全量/new generation 不保留旧 tombstone）；**事务提交后**才发首请求（失败/崩溃时持久化状态仍是 `generation=newGen, rebuilding=1`，重启发现 rebuilding=1 会用 `newGen+1` 再清场，不会把半成品/幽灵行当完整缓存）。
   - 首请求 `GET /v1/tenders/delta?archiveState=all&limit=100`（`since` 省略/空）；增量带 `since=syncToken`。
3. 每页响应 `{items, removed, nextCursor, hasMore, syncToken}`：
   - 在一个 SQLite 事务里按 `id` + `revision` upsert `items`（仅当 `入参 revision >= 现有 revision`）；**任何 `items` upsert 成功后同事务 `DELETE FROM radar_tender_removed WHERE account_key=? AND id=?` 并置 `hidden=0, hidden_reason=NULL`（BLOCK 5）**；**列表/delta item 仅含列表字段，upsert 时将 `detail_revision=NULL`（BLOCK 1，除非同事务能证明 payload 是完整详情）**；写入当前 target `generation`；按 `removed` 更新/移除/tombstone（§3.4，先做未知名幂等忽略）；**不写 `sync_token`**。
   - **首次全量 `full:true`**：`since` 缺省/空等价于 `r=0, full:true`；多页每页 `nextCursor` 保留 `full:true`，直到 `hasMore=false` 才给 `syncToken`（`full:false` + 水位）；首次全量全程 `removed=[]`（平台已修多页首轮语义，contract §6.1/§6.2）。客户端防御仍保留：`full=true`/首次全量直到首个 `hasMore=false` 前若收到非空 `removed`，一律忽略不删行/不写 tombstone 并记诊断；只有 `syncToken` 且 `full:false` 才进入增量模式。
   - `hasMore=true`：下一页用 `since=response.nextCursor`；继续循环；`syncToken` 字段忽略（首次为 null / 增量为旧 token 回显，契约 §3.1#2）。
   - `hasMore=false`：在**同一事务**提交本页并 `UPDATE radar_sync_state SET sync_token=response.syncToken, last_synced_at=now, last_full_sync_at=(首次?now:保留), rebuilding=0, last_error_code=NULL`；只有这里能改持久化 token 并解除 rebuilding（开始清场时数据库已无旧 generation 行，不再有结尾 `DELETE ... generation < newGen` 的冗余步骤）。
   - 若页数上限保护 `MAX_PAGES=1000` 触发：按失败处理，不写 token/不清 rebuilding，显示明确错误（不静默截断；下次重试新 generation 清场）。
4. 任何一页网络失败/403/500/epoch 取消：不写 token；增量模式保留旧 token 与已按 revision 合并的行（幂等重放安全）；首次全量模式保留 `rebuilding=1` 与已写入的新 generation 行（读接口不可见），标记 `last_error_code`，UI 本次会话保留旧内存快照标离线/重建；**重启后发现 rebuilding=1 或 token 为空 → 数据库无旧完整缓存，不展示 partial 行，重新首次全量到新 generation（开始再清场）**。
5. 首次全量（`since` 空）：契约保证 `removed=[]`；多页扫描所有可见行；最后 `hasMore=false` 的 `syncToken` 可持久化；开始清场时已删旧行与旧批注缓存（§3.5），结束时无需再删 `< newGen` 行。
6. 列表分页与增量游标分离：服务端搜索 `GET /v1/tenders` 的 `cursor` 仅存在渲染层搜索态；不写 `radar_sync_state`，不回写云缓存（详见 §9.3）。

### 3.4 `removed` 处置表（契约 §6.5；BLOCK 4/5）

**全局前置规则（所有 reason 分支最前面）**：先查 `radar_tender(account_key, id)` 或 `radar_tender_removed(account_key, id)`：
- **id 既不在本地缓存也不在已有 tombstone → 幂等忽略**：不写 tombstone、不增加 `removedCount`、不清任何附件/批注、不报错/不弹提示（只 debug 日志）；派生 tombstone 会把历史上从未可见的 excluded 变化带入（契约 §6.5）。
- 仅当 id 在本地缓存或已有 tombstone 时，才按该 reason 写/更新 tombstone 并执行清理；若 `removed.revision < 缓存行 revision`（本地已有更新写结果）也忽略该 removed。
- **任何 `items` upsert 成功（新 revision ≥ 缓存）时同事务删除 `radar_tender_removed(account_key,id)` 并置 `hidden=0, hidden_reason=NULL`（BLOCK 5）**：覆盖 `band_reject` 恢复为非 reject、管理员 restore（软删/排除恢复后作为 item 重新出现）等场景；`removedCount` 随之减少。

| `reason` | 缓存动作（仅 id 已存在本地时） | UI/副作用 |
|---|---|---|
| `deleted` | 从 `radar_tender` 删除；写 `radar_tender_removed(reason='deleted', last_title=旧标题)`；清该商机 `radar_attachment_cache` 行与字节；清 `radar_annotation_cache` | 列表显示移除计数条（只有已存在行计数）；若当前选中 → 详情切「内容已下线」；不自动重试；已导入标书项目仍可本地打开 |
| `excluded` | 同 `deleted`，`reason='excluded'` | 文案「平台已排除，不再可见」；后续 GET 404 |
| `archived` | 仅当未来使用 active 窗口时：把行 `archive_state='archived'` 保留 payload；`radar_tender_removed(reason='archived')` 可提示「已移入已归档」；在 P1 `all` 窗口正常情况下不会出现 | 提示「这 1 条商机已归档，可在「已归档」查看」；不清附件缓存 |
| `unarchived` | 同上反方向：行 `archive_state='active'`；清 removed 记录 | 从已归档列表移出，active 可见（若在 `all` 窗口则作为 item 更新出现） |
| `band_reject` | `radar_tender.hidden=1, hidden_reason='band_reject'`；写 `radar_tender_removed(reason='band_reject', last_title)` 供「含归档/已移除」提示；不删 payload；**后续若作为 item 恢复（非 reject）：upsert 清除 tombstone + `hidden=0, hidden_reason=NULL`** | 默认列表不再显示；移除提示文案「匹配度变为不推荐，已移出默认列表」；不算删除，不显示「内容已下线」；恢复后提示条计数减 1 |
| `unknown`（未来新增） | 若 id 在缓存中存在：移出默认列表并写 tombstone `reason='unknown'`（保留 payload 以便回滚），显示中性「已从平台列表移除（原因未识别）」；若不在缓存：**幂等忽略**（不写 tombstone，不报错） | 契约 §6.5：对未知 id 必须幂等忽略；日志记录 code/reason 供诊断 |

补充：**removed 原因优先级冻结（contract §6.5/R-18）：`deleted` > `excluded` > `archived`/`unarchived`（离开当前 archiveState 窗口）> `band_reject`；一行只产出一个 reason。** `removed` 条目与 `items` 共享 revision 窗口；同一页先 upsert items（含清 tombstone）再处理 removed。单桶 `archiveState=all` 合法；单桶下不产生 `archived`/`unarchived` removed，本表保留二者供未来独立窗口。sweep 排除 `band=reject`（测试库命中 30）；21 行历史 `deadline_passed excluded` 保持；桌面只按 response `archiveState/archiveReason` 展示。

### 3.5 `SYNC_TOKEN_INVALID` 与权限收回恢复（BLOCK 13；contract §4/§6.2/§6.3/§9.2）

**400 `SYNC_TOKEN_INVALID`（契约 §6.1、§4、§6.4、§9.2）：**

1. 不重试旧 token（禁止循环）；`RadarSyncCoordinator` 原子清该账号的**云端元数据缓存**：`sync_token=NULL`、`radar_tender`/`radar_annotation_cache`/`radar_tender_removed`（属元数据缓存）/`radar_attachment_cache` 索引该账号行清空、`sync_state.rebuilding=1`、generation 按 §3.3 新目标递增；**不触碰**用户桶（`manual/shared/overlays/annotationDrafts`）、`project.json`、`privacy/*`、旧桶；**附件字节不强制删**（按 `attachmentsVersion` 键可重新命中；孤立字节由 §7.2 配额清理回收；`deleted/excluded` 清字节在 §3.4）。
2. 渲染层保留上一份内存快照继续显示，标固定状态条 `正在重建本地缓存…`（`StatusSlot`），不清屏、不把旧数据冒充最新；状态条可带 `详情` 看最后一次同步时间。
3. 立即执行一次**首次全量**（`since` 省略）多页 drain；只有 `hasMore=false` 写新 token、`rebuilding=0`；成功后广播全量快照替换，旧内存快照丢弃；失败保留空数据库缓存 + 旧内存快照仅本次会话可见（重启不可见），常驻错误卡（手动 `重试`，自动重试 ≤2 次：30s、2min，每次 1 次 HTTP，§3.7 预算；禁止无限循环）。
4. 重建可重入：再次收到 `SYNC_TOKEN_INVALID` 仍按上述流程，不叠加并发（single-flight）。
5. **平台迁移/滚动与回滚（B11/C18）**：平台上线/迁移顺序要求先停旧写副本（单写者切换）→ repair `revision=0` 行 → 递增 `sync.token.version` 使旧 token 失效后再开放桌面 0.1.8；桌面收到 `SYNC_TOKEN_INVALID` 按本流程清元数据缓存+首次全量重建，不缓存跨平台升级的旧 token/旧详情断言；回滚后再升级同样 repair + 强制全量；平台不会把恢复权限前的旧 token 判无效（客户端自行清 token 后发无 since 首次全量）。
6. **旧接口忽略 gate 的说明**：§5.4 的 gate 是桌面本地防重复提交，不依赖旧接口服务端幂等；网络失败后的旧写重试必须先刷新确认。

**403 `FORBIDDEN` / `ACCESS_DISABLED`（读 GET 统一整片权限收回；PlatformOwner 裁定已落入 contract §4/§9.2，BLOCK 13）：**

- **触发面统一**：**任何 `/v1` 读 GET 返回 403 `FORBIDDEN` 或 `ACCESS_DISABLED`**（不只 delta；含 `GET /v1/tenders`、`/v1/tenders/:id`、`/timeline`、`/document`、`/attachments/:aid`、`/annotations` 等）统一进入本整片权限收回分支；**读 403 不清登录令牌/不登出（只有 401 `AUTHENTICATION_REQUIRED`/`PLATFORM_SESSION_EXPIRED` 才清票/引导重登）**；写操作 403（含写批注、写操作返回 `ACCESS_DISABLED`）仍为动作级错误卡（不清缓存、不改 token）。
- 不推进 token；清/隐藏该账号云端缓存：`radar_tender`/`radar_annotation_cache`/`radar_tender_removed` + `radar_attachment_cache` 索引与字节全部清空（整片权限收回不应留可浏览副本）；重置 `sync_token=NULL`；`sync_state.last_error_code` 记录原始 code（`FORBIDDEN`/`ACCESS_DISABLED`）；置 `forbidden` 状态；UI 统一显示 `当前账号无权查看团队商机` 持久空态/状态条 + `你的本机商机仍可使用；如需访问团队商机，请联系管理员或切换有权限的账号。`；本地手动商机仍可用；**登录票保留，恢复权限无需重新登录**。
- 恢复权限后（下次前台/手动重试/重新登录）客户端必须无 token 走首次全量（清状态后无 token）；**不要求服务端拒绝旧 token**（服务端 token 不带权限 epoch；客户端自行已清）；恢复成功后页面回 active。
- 验收：读 GET 403（`FORBIDDEN` 或 `ACCESS_DISABLED`，含批注 `/annotations`）后该账号 `radar_tender`/`radar_annotation_cache`/`radar_tender_removed`/附件索引字节计数为 0、`sync_token` 为空、状态 `forbidden`、**登录令牌仍保留（仅 401 清）**；写 403 不触发清缓存/不改 token（对照断言）。

### 3.6 ETag / 304 使用边界（契约 §6.4）

| 请求 | 是否发 `If-None-Match` | 304 处理 | 禁止事项 |
|---|---|---|---|
| `GET /v1/tenders/:id` 详情 | **仅当 `radar_tender.detail_revision IS NOT NULL AND detail_revision == revision`** 才发 `If-None-Match: W/"<revision>"`；列表/delta 缓存行（`detail_revision=NULL`）、写成功非完整回填/409-428 current 合并后一律不带 | 使用完整详情缓存 payload 更新 `fetched_at`，不当作错误/空数据；若非 200（304 以外）照常处理 | 不得用 304 覆盖草稿/关闭编辑；403/404 不会被 304 绕过；**仅 delta/列表缓存的行打开详情必须发无 If-None-Match 的 200 请求，不得 304（BLOCK 1）**；409/428 补全详情必须不带 If-None-Match 拿 200 后写 `detail_revision` |
| `GET /v1/tenders` 服务端搜索/列表分页 | 仅当渲染层持有**完全相同请求指纹**（查询参数含 cursor/archiveState/q/buyer/deadline 全一致）的上一份响应与 ETag 时携带；切换筛选/cursor/账号立即丢弃旧 ETag | 复用上次该请求的响应数据（同一页同筛选），不写 syncToken，不写云缓存 | 不得跨 cursor/跨账号/跨权限复用到 304；不得把 304 当「列表为空」 |
| `GET /v1/tenders/delta` | P1 默认**不带** `If-None-Match`（可选优化）；若后续启用，只对相同 token+参数+账号且持有上次响应摘要时携带 | 视为「该请求无变化」：保持 token 与本地数据，仅更新 `last_synced_at`；不得因 304 推进/清 token | 不得用 ETag 替代 `hasMore/syncToken` 语义 |
| 写接口响应 | 不发送 `If-None-Match`；读取响应头 `ETag: W/"<revision>"` 可选校验与 body revision 一致 | 以 body `revision` 为准回填；头不一致记日志（不改状态） | 不缓存写响应做 304 |
| `GET /v1/tenders/:id/timeline` / annotations | P1 无 ETag（已定），不发送 | — | 不自行猜测 ETag；批注列表按父行 `revision` 联动拉取（§6.5） |

### 3.7 离线 / 断网 / 失败重试与界面状态

**主进程同步状态**（`radar_sync_state`/内存）与渲染层显示：

| 状态 | 触发 | 列表/状态条 | 重试策略 |
|---|---|---|---|
| `syncing` | 同步进行中 | 顶部 ticker 点/文案 `同步中…`（现有 ticker `index.tsx:1448` 可扩展） | — |
| `synced` | 最近一次成功 | `已同步 · 最后同步 {MM-DD HH:mm}` | — |
| `offline_stale` | 网络无响应（`TRANSPORT_ERROR`/`TIMEOUT`/`CONNECTOR_IO`）或 5xx | 固定状态条 `离线 · 显示 {MM-DD HH:mm} 的本地缓存`；列表保留缓存行（**修掉现状失败清空团队行** `index.tsx:495-508`） | 同步协调器独占自动退避 30s→2min→10min（≤3 次，每次失败 1 次 HTTP，§3.7 预算），之后仅手动 `刷新` 或回前台触发 |
| `auth_required` | 401 `AUTHENTICATION_REQUIRED`/`PLATFORM_SESSION_EXPIRED` | `平台登录已失效，请重新登录` + 持久提示；列表只读缓存标离线/过期 | 不自动重试；引导设置页登录（现有平台状态流） |
| `forbidden` | 读 GET 403 `FORBIDDEN`/`ACCESS_DISABLED`（统一） | `当前账号无权查看团队商机` 空态/状态条；本地 manual 仍可用；**不清登录令牌（仅 401 清）** | 不自动重试；权限恢复后首次全量（§3.5） |
| `rebuilding` | `SYNC_TOKEN_INVALID` / 首次全量失败重启（`rebuilding=1`） | 固定状态条 `正在重建本地缓存…`，本次会话旧内存快照仍可看（标「上次数据」；重启后无内存快照且数据库已清场则不展示 partial/旧行） | 重建失败最多 2 次自动（30s/2min，每次 1 次 HTTP），之后手动 |
| `identity_unconfirmed` | 有票但无持久化/内存 userId（BLOCK 2） | 固定状态 `正在确认账号…` / 离线时 `无法确认当前账号，请联网后重试`；不发 delta、不读写云缓存/账号桶/项目导入/工具写 | 不自动重试；bootstrap 成功后自动恢复同一账号缓存 |
| `capability_unknown` | 首次启动 `/v1/me` 网络失败/尚未返回（B12） | `正在确认平台能力…`；不发 delta/不判 legacy；已确认过则沿用上次 capability | 手动刷新/前台重试 `/v1/me` |
| `rate_limited` | 429 | toast/状态条 `操作太频繁了，请稍后重试`（沿用 `CODE_COPY.RATE_LIMITED` `api-client.ts:320`）；保留缓存 | 尊重 `Retry-After`（主进程已解析 `retryAfterMs`，`external-service.ts:763-766`） |
| `validation_error` | 400（非 token） | 常驻错误条显示原因；不重试 | 手动修正/升级客户端 |
| `legacy` | `/v1/me` 无 `capabilities` 字段（B12）；或对象存在但对应能力位为 false（逐位门控） | 不显示已同步/缓存状态；保留旧整页加载与错误提示；不发 `/delta`（旧服务端 JSON 404 不得当删除/空）；对应位 false 的入口禁用/隐藏并给中性说明 | 手动刷新重新探测 `/v1/me` |

**重试预算（N6 冻结；按请求类别分层，避免两层放大）**：
- **同步 GET（delta/首次全量，由 `RadarSyncCoordinator` 独占重试）**：传输层对同步 GET 强制 `maxRetries=0`，每次失败只产生 **1 次 HTTP**；协调器自动重试：增量 **最多 3 次（间隔 30s/2min/10min，总 HTTP ≤4）**，重建 **最多 2 次（30s/2min，总 HTTP ≤3）**；之后仅手动刷新/回前台触发；同步在飞单飞 join 不增发；渲染层不重试。
- **非同步 GET（详情/时间线/附件/搜索等用户发起读）**：不走协调器自动退避；由主进程传输层单层最多重试 2 次（429/5xx；总 HTTP 1+2=3，`external-service.ts:730-780`）；渲染层 `TenderRadarClient` 桌面配置 `maxRetries: 0` 不叠加（`client.ts:416-438` 自动重试仅保留 mock/非桌面调用）。
- **写请求（含带 `Idempotency-Key`、含旧接口）**：自动重试 **0 次**，每次尝试 1 次 HTTP（`external-service.ts:735` 删除 `idempotencyKey` 触发重试；写一律不重试；同步 GET 由协调器显式传 `maxRetries:0`/同步标记）。
- **计数口径**：① 用户发起次数 = 点击/操作次数（连点 N 次经 gate/单飞 join 只算 1 次逻辑请求）；② 协调器自动重试次数单独计（同步 GET ≤3 / 重建 ≤2）；③ 底层 HTTP 次数按上面预算（同步每次失败 1 次；非同步 GET ≤1+2；写 1）；三者分别断言、不相加冒充用户请求。写失败后不加额外请求（除非用户点重试）。
- 离线时前端不清缓存、不清选中、不清草稿；列表筛选仍作用于缓存行；顶栏状态点/ticker 表明「离线」。

### 3.8 跨账号切换与登出清理

- **账号切换检测（N3）**：主进程监听平台状态/用户改变（`platform-status` 事件现有渲染层监听 `index.tsx:1230-1242`；主进程可扩展事件携带 `accountKey` 变更或在 local action 响应里带 `accountKey`）；`platform.userId` 绑定值变化、登录/换票清除旧绑定、或 bootstrap `user.id` 与当前 confirmed 账号不一致时触发。**登录账号 A 后新登录账号 B 时必须先清除 A 的 userId 绑定**（新登录响应无 `user.id` 则新票落盘前清除）；若 bootstrap 失败/未完成，状态为 `unconfirmed`，不得读 A 的桶/缓存。变化时：
  1. `RadarSyncCoordinator` 递增 epoch 并 abort 旧账号在飞同步/请求；清旧账号 `sync_state`/云元数据缓存/`radar_tender_removed`/附件索引与字节（或按 §3.5 整片收回）；旧账号用户桶保留隐藏；
  2. 渲染层清空 `items/selected/analysis/notes`、编辑草稿缓冲、`TenderRadarViewSnapshots`（`view.clear`，现有 action `tender-radar-local-actions.ts:94-96`）；切换项目列表缓存账号前缀（§8.2）；
  3. 新账号从自己的桶读缓存/首次全量；绝不显示上一账号的 `manual/overlays/annotationDrafts`/附件缓存（旧 OS 桶 `shared` 仅按 §2.3 合并视图只读呈现，不属于上一账号数据；契约 §8.4 #7）。
- **登录切换与 bootstrap 时序（N3）**：A 已登录 → 登出/新登录 B：新票落盘前清除 A 的 `platform.userId` 绑定；bootstrap 失败/未完成 → `unconfirmed`（无 accountKey，不读写任何账号桶/缓存/桶）；bootstrap 成功返回 B → 绑定 B、切到 B 并从 B 桶/云缓存读取，同时按上条清 A 云缓存；若登录响应直接带 `user.id=B`，可直接原子绑定 B（仍需 bootstrap 确认能力）。
- **登出**（`platform-session.ts:848-890` 现状只清票/settings）：
  - 主进程收到登出/live→loggedOut：停止同步；清当前账号的可重建云缓存（`radar_tender`/`radar_annotation_cache`/`radar_tender_removed`/`radar_sync_state` 该账号行 + 该账号附件字节与索引，契约 §9.4「账号登出/切换清该账号缓存」）。
  - 用户数据（账号桶 + 旧桶 `manual/shared/overlays/annotationDrafts`）**不删除**但不可见；重新登录同账号可恢复；其他账号/未登录看不到（未登录只读 `local` 旧桶；旧桶 `shared` 是唯一 shared；**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**，§2.3 合并视图只读呈现；账号桶不含 `shared`/`privacy`；`privacy` 只读旧桶）。显式「同时清除本机数据」才删账号桶（作为后续可选设置项，P1 不新增 UI 也可通过登出后手动清理；不列为 P1 交付项）。
  - 旧桶 `local` 始终保留（契约 @1f6e4d6fd §8.4#7/§9.1/§9.2）；登出/切换本身不改动旧条目（不自动迁移、不整体删除、不重写既有 `shared` 记录；允许的旧桶 `shared` 定向写入/更新/清除联系人引用仅经 §2.3 路由且不因登出/切换发生）；`privacy/epoch.json`、`privacy/sessions/*`、`privacyRevision` 保留在 OS principal 不按账号重置（契约 §9.1、§8.4 #7；`external-service-registration.ts:24-25,38-49`）；`TenderRadarViewSnapshots` 清空（`tender-radar-local-actions.ts:120`）；**登出/切换同时清理所有无归属旧附件路径 `radar-cache/attachments/<tenderId>/...`（BLOCK 14）**。

---

## 4. 读路径与错误码映射

### 4.1 读来源规则

| 读取 | 来源 | 刷新/条件 |
|---|---|---|
| 默认列表（活跃/已归档/全部（含归档）） | 主进程 SQLite 缓存（按 `accountKey` + `archiveState` 本地过滤；`hidden=0`）；legacy 模式回退 `GET /v1/tenders` 整页 | 挂载/前台/手动/定时 delta；不因 `GET /v1/tenders` 普通分页改写缓存 |
| 服务端搜索（`q/buyer/deadlineFrom/deadlineTo`） | `GET /v1/tenders` keyset 分页 | 搜索态独立；不改 token；见 §9.3 |
| 详情 | 先展示缓存中的行（含归档/tombstone 判断），再 `GET /v1/tenders/:id`：**仅当 `detail_revision == revision` 带 `If-None-Match: W/"<revision>"`，否则不带拿 200 完整详情** | 200 写缓存并置 `detail_revision=响应 revision`；304 用完整详情缓存；403/404 更新状态（§4.2）；409/428 补全详情必须不带 If-None-Match（BLOCK 1） |
| 原文 `/document`、时间线 `/timeline`、相似案例 `/similar` | 详情打开/切 tab 时按现有方式取；归档行仍 200 | `/timeline` 新 kind 需扩展 normalize；旧四类 id 保持 `version-/claim-/job-/followup-`，新事件命名空间 id（B6）；`/document`、`/similar` 归档仍读（契约 §7.2） |
| 团队批注 | `GET /v1/tenders/:id/annotations?limit=100&cursor=`（MAX_PAGES=10，最多 1000；截断不标完整） | 父行 revision 变化或打开批注 tab 时拉取（§6.5）；可见性语义：有雷达读权限但 tender 不可见 404，无雷达读权限 403；**读 403（`FORBIDDEN`/`ACCESS_DISABLED`）统一进 §3.5 整片权限收回（不清登录令牌）** |
| 团队附件 | 本地缓存命中 → 否则 `GET /v1/tenders/:id/attachments/:aid` | 键按 `attachmentsVersion`（§7） |
| 标书导入判重/项目列表 | 本地 `project.json` 扫描/缓存，0 网络（§8） | 不调用 tender 接口 |

### 4.2 HTTP / 错误码 → Desktop 映射（契约 §4）

| HTTP / `error.code` | 触发场景 | Desktop 呈现（APP 内） | 是否重试 |
|---|---|---|---|
| 200（active/archived） | 详情/子资源 GET | 正常渲染；archived 加归档只读态 | — |
| 304 | 详情/搜索条件请求命中 | 用本地缓存；不改 token、不重试 | — |
| 400 `VALIDATION_ERROR` | 参数/If-Match 格式/note 超 4000/批注 trim 后超 20k 码点或 80k 字节/1000 条 | 常驻错误条/DecisionCard 显示原因（如 `批注正文需为 1–20000 字` / `结果说明不能超过 4000 字`）；保留输入 | 否 |
| 400 `SYNC_TOKEN_INVALID` | delta token 失效 | 走 §3.5 首次全量重建 | 否（不重试旧 token） |
| 401 `AUTHENTICATION_REQUIRED`/`PLATFORM_SESSION_EXPIRED` | 平台票失效（**唯一清登录令牌/引导重登**路径） | 持久提示 `平台登录已失效，请重新登录`；保留本地数据；引导登录 | 否 |
| 403 `FORBIDDEN` | 无雷达读权限 / 非作者改删批注 / 非 owner 改状态 / 非 owner 回填归档结果 / 权限收回 | **任何读 GET 403（含详情/同步/时间线/文档/附件/批注 `/annotations`/列表/搜索）→ 统一进入 §3.5 整片权限收回分支（清该账号 `radar_tender`/`radar_annotation_cache`/`radar_tender_removed`/附件索引字节、重置 `sync_token`、置 `forbidden`；**不清登录令牌，仅 401 清**；contract §4/§6.2/§6.3/§9.2 追加口径 ①）**；列表/详情显示 `当前账号无权查看团队商机`/`无权查看这条商机` 页；**写 403（含写批注）→ 仅动作级常驻错误卡，不清缓存、不改 token、不重试**；归档未认领回填 403 专属文案见 §5.3 | 否 |
| 403 `ACCESS_DISABLED` | 部署关闭客户端接入/权限关闭 | **与 `FORBIDDEN` 同一分支（contract §6.2/§6.3/§9.2 追加口径 ① 最终；§4 表已按同一分支落文）**：读 GET 403 走 §3.5 整片权限收回（清元数据/附件索引字节+重置 `sync_token`、置 `forbidden`、统一文案 `当前账号无权查看团队商机`；**不清登录令牌，仅 401 清**）；写 403 动作级错误卡不清缓存/不改 token；不重试 | 否 |
| 403 `CLIENT_UPGRADE_REQUIRED` | 旧客户端导出签发被拒 | 沿用现状提示升级（契约 §4） | 否 |
| 404 `NOT_FOUND` | 不存在/excluded/软删；superseded 附件；已软删批注；不可见 tender 的批注 | 若当前行在缓存中 → 转 tombstone 并显示**内容已下线/不可见**（不是网络错）；若查询前就无缓存 → 空态 `平台已不提供这条商机（已删除或不可见）`；附件 404 → `平台未提供该附件（已下线或已被替换）`；不显示「请检查网络」 | 否 |
| 409 `REVISION_CONFLICT` | 写 | §5.3 冲突卡：用 `applyConflictCurrent` 合入 `current`（固定键集按 §4；认领人显示名用本地已知 `ownerName`，否则「已认领（其他成员）」，不显示短 userId）+ 至多刷新一次**不带 If-None-Match 的详情（必须 200）**，写 `detail_revision`；保留草稿；不自动重放 | 仅用户重新确认 |
| 409 `TENDER_ARCHIVED` | 归档行禁止写 | 切归档只读态 + 常驻卡 `这条商机已归档，仅支持结果回填、批注、反馈与导出；本次操作没有提交` | 否 |
| 409 `TENDER_DELETED` | 新接口/带 If-Match 命中软删 | tombstone + 清附件缓存 + 详情「内容已下线」；已导入项目仍可打开 | 否 |
| 409 `IDEMPOTENCY_CONFLICT` | 同 key 不同请求 | 常驻错误 `请求标识冲突，本次操作没有提交`；用户重新发起用新 key | 否（不自动） |
| 409 `CONFLICT`（旧语义） | 已被他人认领/tenderVersion 非当前/不可重试/excluded | 沿用旧提示 `这条商机已被其他人更新，请刷新后重试`（`api-client.ts:315`）+ 刷新一次；不循环 | 否 |
| 409 `RESULT_NOT_EXPORTABLE` | 分析不可导出 | 沿用现状提示原因（`CODE_COPY` 可扩展） | 否 |
| 428 `PRECONDITION_REQUIRED` | 新接口缺 If-Match（应是客户端 bug/状态漂移；contract v1.1 允许带 `current`） | 常驻卡 `需要先刷新这条商机再操作`；**若带 `error.current` 按 §5.3 用 `applyConflictCurrent` 合并（同 409 形状）并刷新详情至多 1 次（不带 If-None-Match，必须 200 写 `detail_revision`）；无 `current` 则仅刷新详情一次**；不自动重发写；记诊断 id | 仅用户重新确认 |
| 429 `QUOTA_EXCEEDED` | 配额/预算 | 沿用现状（`api-client.ts:316`；详情已有 quota 文案） | 否 |
| 429 `RATE_LIMITED` | 频率限制 | 沿用 `操作太频繁了，请稍后重试`；保留输入/缓存 | 退避/手动 |
| 5xx `SERVICE_UNAVAILABLE`/`INTERNAL_ERROR` 等 | 平台错误 | 状态条/持久错误 `平台服务出错（HTTP 5xx，码），可以稍后重试`；**不冒充网络错误**（现状 `describeFailure` 已区分，`api-client.ts:371-403`）；保留缓存 | 退避/手动 |
| 410（服务端不下发） | 契约明确不用 410 | 若意外收到按 `404 NOT_FOUND` 处理为内容已下线 | 否 |
| 本地 `TRANSPORT_ERROR`/`TIMEOUT`/`CONNECTOR_IO` | 本机没拿到响应 | `连不上招标雷达平台` / `请求超时`；保留缓存标离线；只有这一类叫网络问题 | 自动退避/手动 |

**错误链条修复落点（现状把 `error.code`/`current` 丢掉，必须一起改）：**

1. 主进程 `external-service.ts:762-782`：对 `status >= 400` 解析响应 JSON 信封（`result.data`），把 `{code,message,current,status,requestId}` 带进 `ConnectorRequestResult.error`；保留 401/403/ACCESS_DISABLED/404 纯文本特判；409 不重试（现逻辑 `retryable = 429 || >=500` 已正确）。
2. IPC 类型 `apps/desktop/electron/preload/api-types.ts:100-101`：error 增加 `current?: unknown`（仅业务摘要对象，无密钥）。
3. 渲染层 `api-client.ts:68-103`：`GATE_COPY`/`known` 增加 `REVISION_CONFLICT`、`TENDER_ARCHIVED`、`TENDER_DELETED`、`PRECONDITION_REQUIRED`、`SYNC_TOKEN_INVALID`、`IDEMPOTENCY_CONFLICT`；`errorCode` 保留服务端 code/message/status 并挂 `current`；`CODE_COPY` 增对应人话（不能落成未知错误/网络错误）；`describeFailure` 对这些码返回 `retryable:false` 并保留 `current`（可扩展 `FailureCopy.current`）。
4. `TenderRadarError`（`packages/connectors/src/tender-radar/types.ts:63-85`）：增加新 code 联合成员与可选 `current?: TenderConflictCurrent`、`status` 已有；`client.ts:61-66` `ERROR_CODES` 与 `:170-190` `mappedError` 读 `nested.current`；`normalize.ts` 新增 delta/annotation 解析。
5. 渲染层 detail/list 使用统一 `describeFailure` + 新错误组件（§9.2），不再把 404/409 落成 `CONFLICT`/`NOT_FOUND` 旧一句文案（现状 `api-client.ts:314-315`）。

### 4.3 归档商机在列表/详情/附件/时间线/L3 的呈现与操作矩阵

**列表：**

- 生命周期分段 `活跃`（默认，`archiveState=active`）/`已归档`（`archiveState=archived`）/`全部（含归档）`（`archiveState=all`；不含 excluded/已删除）。
- 归档行：标题旁 `已归档` 徽标；meta 行 `归档于 {archivedAt 本地时间} · {原因}`，原因文案 `截止已过（自动归档）` / `管理员归档` / `平台未说明归档原因`；排序沿用现有本地排序 `model.ts:146-172`；不显示「生成详评/认领/状态」等快捷动作（现状列表本来只有打开/打开已导入：`radar-list.tsx:38-40`）；保留 `已导入标书 · 打开`（本地打开，§8）。
- 归档空态：`还没有归档商机` + 小字 `商机截止 7 天后会自动归到这里，仍可查看详情和附件。`（`deadline` 为空永不自动归档，契约 §7.1）。

**详情（`RadarDetail` 新增只读态，不改现有路由）：**

- 归档固定横幅（保留在流内固定位置，不挤压正文高度变化）：`已归档 · {archivedAt} · {reason}` + 说明 `仍可查看详情、原文、附件与时间线；可回填中标结果、追加批注、提交反馈和导出；不能认领、推进状态或生成新详评。`
- 操作矩阵（本地先禁用 + gate 不发请求；服务端仍权威）：

| 入口（现有落点） | 归档态 | 本地文案/行为 |
|---|---|---|
| 认领/取消认领（`radar-detail.tsx:683`） | **禁** | 按钮 disabled + 文本 `已归档 · 不能认领`/`已归档 · 不能取消认领`；`onClick` 受 gate 拦截，请求数 0；tooltip `归档商机仅支持只读查看与结果回填` |
| 生成/重新生成详评（`:687`） | **禁** | disabled，标题 `已归档商机不能生成新详评`；不发 POST、不扣配额 |
| 状态选择器（`WhoFollows` `:126` / 下一步 `:695`） | 仅 `won`/`lost` 可选；`new/following/paused` disabled；**仅认领人或管理员（`CanClaimAny`）可成功回填（owner 裁定 2，平台不加豁免）** | 选择 `已中标`/`未中标` → 弹 `回填中标结果` 确认（含可选结果说明 ≤4000 字）；选择其它被禁项无反应；文案 `归档商机只能回填中标或未中标结果`；**桌面实现选择，非契约强制要求：未认领归档行（`claimedBy` 为空 + 归档态）在确认前固定提示 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（contract 允许确认前自行提示，非强制；不按当前用户 id/角色区分；已认领归档行不显示该通用提示）；普通成员提交服务端 403 时展示同文案常驻错误卡，请求计数 1、不重试（不自动重发、不提供重试动作）** |
| 取消既有分析（`actions.cancel`；按钮渲染 `radar-detail.tsx:867`） | 允许 | 保留按钮；服务端允许（契约 §7.2） |
| 提交反馈（`worthwhile`） | 允许 | 保留；成功 toast `感谢反馈，已记录` |
| 导出简报 / 下载导出 | 允许 | 保留；成功流程不变（`index.tsx:869-884`、`:1581`）；响应回填 revision |
| 上传/新增附件 | **禁** | 现有团队详情无上传按钮，私有共享走的 `share` 仅在私有行；归档行不展示任何上传/共享入口 |
| 批注新增/编辑/软删 | 允许 | 见 §6；归档仍可批注 |
| 读详情/原文/附件/时间线/历史 L3/相似案例 | 允许 | 全部保留；附件缓存/下载只读 |
| 导入到标书写作 `bidSlot` / 已导入打开 | 允许 | 保留；归档 `GET /v1/tenders/:id` 200 使导入可用；已导入打开零网络 |

**附件：** 归档行可下载（服务端 200）；本地缓存命中优先；`superseded` 附件服务端 404 时若本地有旧版本副本则展示 `本机已下载副本（平台已替换/清空）` 可打开/保存，否则显示 `平台已清空该附件，无法重新下载`（不是网络错误）。详见 §7.3。

**时间线：** 归档行 `GET /v1/tenders/:id/timeline` 200；按服务端 `occurredAt DESC, id DESC` 渲染，不本地重排；新增 kind 渲染：
- `annotation`：标题 `团队批注`，显示 `actorName`/`detail`/`已编辑` 徽标；**若 `payload.deleted=true`（软删批注仍输出事件）：展示 `已删除` 标签、不显示编辑/删除入口、保留事件不删除（contract platform-design §6.2）**；
- `analysis`：`团队详评`（状态/操作者；旧 id `job-<id>` 保留，新 id `analysis-<id>`）；可选 `shared`：`商机已共享`（服务端下发时展示，无事件不占位）；
- `feedback`：`详评反馈`（verdict 中文 `值得/不值得`）；
- `export`：`导出简报`（格式/操作者）；
- `attachment`：`附件更新`（名称/解析状态；superseded 标 `已替换`）；
- `archived`/`restored`：`商机已归档`/`商机已恢复`（原因/原因文字）；
- `released`：`已取消认领`；
- 未知 kind：不丢弃整条，用 `kind` 原值降级 `时间线事件`（修复 `normalize.ts:233-257` 目前只认 `TIMELINE_KINDS` 白名单会吞新事件；`types.ts:293` 联合类型需要扩展）；**事件 id 冻结（B6/契约 §2.5）：旧四类保持 `version-<id>`/`claim-<id>`/`job-<id>`/`followup-<id>`；新事件 `claim-release-<id>`/`annotation-<id>`/`feedback-<id>`/`analysis-<id>`/`export-<id>`/`attachment-<id>`/`audit-<id>`/`opportunity-<id>`；桌面不得解析/重写事件 id，只作为稳定 key 消费**；历史仅审计的导出不进入时间线（仅 `radar_export` 台账行投影 `export` 事件）；软删批注 `payload.deleted=true` 仍输出事件。
- 现状渲染 `buildChangeFeed`/`followersOf`（`radar-detail.tsx:604,695`）需消费新 kind 的 `actorName/payload/edited`；旧事件兼容。

**历史 L3：** 归档行仍可读 `GET /v1/analyses/:id`、导出、文档；只在点击「生成团队详评」时被本地闸门挡住（服务端返回 `TENDER_ARCHIVED` 同样兜底）。

### 4.4 软删 / excluded / removed 在桌面的处理（不静默、不假报网络错）

1. **delta `removed`**（§3.4）写入 `radar_tender_removed`；主进程广播 `radar-cache-changed`（含 `removedCount`）。
2. **列表**：
   - 移除计数固定条（固定在列表顶部预留位置/状态条）：`有 {N} 条商机已删除或不可见 · 查看`（点击打开已移除视图；右侧 `关闭` 记 `acknowledged=1`）。
   - 已移除视图（列表内切换，不新增路由）：每行显示 `last_title`（没有则为 `未知商机（{id 前 8 位}）`） + 标签 `已删除`/`平台不可见`/`已移出默认列表（匹配度）` + 时间；无打开按钮，仅提示 `已导入的标书项目不受影响，可在标书写作打开`。
   - 若当前页有行收到 removed：该行**原位**变为禁用形态 `已删除 · 不可再操作`（直到下次列表刷新），不无声消失。
3. **详情**：
   - 当前选中收到 removed 或详情 GET 返回 404：切换为「内容已下线」面板：
     - `deleted`：标题 `内容已下线`，正文 `这条商机已从平台删除，无法继续查看或操作。已导入的标书项目仍可在本机打开。` 按钮 `返回列表` / `打开标书项目（本机）`（若已导入）；
     - `excluded`：正文 `平台已将这条商机排除，不再对桌面可见。`；
     - 无 tombstone 原因的 404：正文 `平台已不提供这条商机（已删除或不可见）。`；
     - 不显示「重试」/「检查网络」，不调用 `TRANSPORT_ERROR` 文案。
   - 403 详情（`FORBIDDEN`/`ACCESS_DISABLED` 统一）：**进入 §3.5 整片权限收回分支**（清该账号缓存/附件索引字节、重置 token、置 forbidden；**不清登录令牌，仅 401 清**），页面 `无权查看这条商机` + `当前账号没有雷达读权限，或权限已被收回。`，操作 `返回列表`、`重新检查`（手动重试会走无 token 首次全量，非循环）；写 403 不触发本分支。
4. **缓存清理**：`deleted/excluded` 清该商机附件字节+索引+批注缓存（契约 §6.5）；已导入标书项目保留（项目文件与 `source.snapshot` 在本地，不依赖云缓存）。
5. **同步/通知**：不把 removed 当网络错误；若同时网络失败，两条状态分开（离线状态条 + 移除计数条）。

---

## 5. 写路径

### 5.1 写接口清单与客户端义务

| 动作 | 端点 | If-Match | Idempotency-Key | 成功回包须消费 | 归档态 | 现状调用/守卫 |
|---|---|---|---|---|---|---|
| 认领 | `POST /v1/tenders/:id/claim` | 可选；lifecycle 下带 `W/"<revision>"` | **旧接口忽略 key（B4）**；桌面仍带现有 `id('claim')` 但不依赖服务端去重 | 同通用规则全集（`revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason`）+ claim 字段 | 禁 | `index.tsx:983-986`；仅 `busy` |
| 释放 | `DELETE /v1/tenders/:id/claim` | 可选；带 | **旧接口忽略 key**；桌面仍带 `id('release')` | 同通用规则全集 + `{released}` | 禁 | `index.tsx:983-986`；仅 `busy` |
| 改状态/结果回填 | `POST /v1/tenders/:id/status` | 可选；带 | **旧接口忽略 key**；桌面带 `id('status')` 但不依赖 | 同通用规则全集 + `{status,ownerUserId,note,updatedAt}` | 仅 `won/lost` + note；仅 owner/`CanClaimAny` | `index.tsx:987-996`；`exactKeys(['status'])` 拒 note；仅 `busy` |
| 生成分析 | `POST /v1/tenders/:id/analyses` | 可选；带父 tender revision | 既有 24h `radar_idempotency`（例外，按旧语义） | 现有响应 + 同通用规则全集；body `tenderVersion` 用 `contentVersion`（数值=现有 `version`），不得用 `revision` | 禁 | `index.tsx:885-951`；已有 `submittingRef` |
| 取消分析 | `POST /v1/analyses/:id/cancel` | 可选；父 tender revision | 现有 `id('cancel')` | 现有响应 + 同通用规则全集 | 允许 | `index.tsx:953-981`；已有 `cancelPendingRef` |
| 反馈 | `POST /v1/analyses/:id/feedback` | 可选；父 tender revision | 现有 `id('feedback')` | 现有 + `feedbackId`（真行 id；旧 `id` 沿用原样）+ 同通用规则全集 | 允许 | `index.tsx:998-1006`；仅 `busy`/`feedbackSent` |
| 导出签发 | `POST /v1/analyses/:id/export` | 可选；父 tender revision | 可选（桌面带 `id('export')`） | 现有 `{exportId,url,expiresAt}` + 同通用规则全集；`exportId`=真实 `radar_export.id`（string，桌面只当 opaque，不用于下载 URL/校验；下载只用响应 `url`/ticket） | 允许 | `index.tsx:869-884`；仅 `busy` |
| 共享商机/上传（私有行） | `POST /v1/uploads`、`POST /v1/opportunities` | N/A（新 tender） | 现有固定 key `id('upload')`/`share-${id}` | `revision/archiveState`（opportunities） | 不适用 | `index.tsx:1080-1097`；仅 `busy` |
| 新增团队批注 | `POST /v1/tenders/:id/annotations` | **强制**（打开确认模态捕获的 expectedRevision，缺捕获才回退缓存/读详情） | **强制** | 完整批注对象 + 同通用规则全集 | 允许 | 新接口 |
| 编辑团队批注 | `PATCH /v1/annotations/:id` | **强制**（父 tender revision：渲染层打开编辑器时捕获并随请求传入） | **强制** | 完整批注 + 同通用规则全集 | 允许 | 新接口 |
| 软删团队批注 | `DELETE /v1/annotations/:id` | **强制**（父 tender revision：渲染层打开删除确认模态时捕获并随请求传入） | **强制** | `{id,deletedAt}` + 同通用规则全集 | 允许 | 新接口 |
| 批量导入本机批注 | `POST /v1/annotations/import` | 不需 | 可选（整批；桌面每批生成 key，长度 1..128） | `{imported, importedItems:[{sourceLocalId,tenderId,id}], skipped:[{sourceLocalId,tenderId?,reason,existingId?}], tenderRevisions:[{tenderId,revision}], revision}`（顶层 `revision` 仅提示不用于父行回填；契约 §3.2#23/B8） | 允许 | 新接口 |

说明：`If-Match` 一律 header，**不进 body**；旧接口 body 键集合不变（contract §8.4 #2）。`Idempotency-Key` 现有连接器已支持 `idempotencyKey` 字段并写入 header（`packages/connectors/src/tender-radar/types.ts:15,25`；`external-service.ts:619`）；**平台裁定 B4：旧接口（除 analyses 24h）忽略 `Idempotency-Key`，桌面旧写不依赖服务端幂等、不自动重试**（§5.4）。`Idempotency-Key` 长度收紧为契约 `1..128` 字符 `[A-Za-z0-9._:-]`（主进程 `validateRequest` `external-service.ts:225-252` 现为 1..200，改为 1..128；超长 400/本地拒绝）。主进程 `exactKeys` 需放行 `note`（现状 `external-service-registration.ts:308` 仅 `['status']`），并校验 `note` ≤4000 字符串；`writeConfirmCopy` 的 status 文案「只改这一个字段」需同步改（`model.ts:1425`）。本地 `status.note` 4000 校验 + 提醒保留（§5.6）。**所有 tender 写回包按同通用规则全集解析/合并；`archiveOverride` 若服务端 additive 附带则保留 raw/忽略，不向普通用户展示（§5.2/§11.3）；批注 body 先 trim 后校验。** 工具写通道的 `If-Match`/`Idempotency-Key` 按方案 A 在主进程注入（§5.7）。

### 5.2 `If-Match` 来源、捕获与回填

- **来源**：按钮/界面确认写（含批注新增/编辑/删除）的 `If-Match` 取渲染层在打开确认模态/编辑器/删除确认模态时捕获的 `expectedRevision`（`selected.revision`/`target.revision`）；后台 delta 或详情刷新不更新它；仅未捕获时才回退当前缓存 `radar_tender.revision`（无缓存先读一次详情）。**PATCH/DELETE 批注必须传入打开编辑器/删除确认模态时捕获的父 revision，主进程不得用缓存值替换/校验（§5.5，N5）**。**模型工具写**按 §5.7 用主进程缓存 `radar_tender.revision` 列（无则先读详情，N2 二分）。主进程只校验格式并注入 header，不得用最新缓存值替换渲染层传入的 expectedRevision；按钮写与工具写共用同一 header 注入与「一次尝试一个 `Idempotency-Key`」。列表行不发起写。
- **捕获时机**：打开确认弹窗（`pendingWrite` 或分析确认/批注发布模态/批注编辑器/删除确认模态）时把 `expectedRevision = target.revision`、`expectedArchiveState = target.archiveState` 存入待写对象/编辑上下文；在用户点确认前，**不因后台 delta 或详情刷新改 `expectedRevision`**；PATCH/DELETE 请求把该值放 `If-Match` header 传给主进程原样透传。
- **弹窗打开期间版本前进**：若缓存收到同 id 更高 revision，模态内出现一行提示（不自动改提交值）：`平台已有新版本（r{old}→r{new}）；确认后将按 r{old} 校验，如提示冲突请刷新后重试。` 用户仍可取消；不自动把用户操作应用到没看过的新状态。
- **格式**：`If-Match: W/"<expectedRevision>"`（契约 §3 唯一格式，`W/"123"`；不支持 `*`/强 ETag/十进制裸值）。封装 `formatIfMatch(revision)`；`TenderRadarWriteOptions` 增 `ifMatch?: string`（`types.ts:6-10`），`writeRequest` 合并 header（`client.ts:392-399`），`uploadAttachment` 现在覆盖 headers（`client.ts:340-343`）需改合并并保留 `If-Match`（虽然上传不写已有 tender，仍保证通用）。
- **legacy 模式**：`target.revision` 缺失时不带 `If-Match`，不显示版本提示；走旧 409/404 语义。
- **成功回填**：写响应回来（任何成功 2xx）：
  1. 解析 `revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason`（同通用规则全集；契约 §3 通用约定；`archiveOverride` 若 additive 出现则保留 raw/忽略不展示）；若缺（legacy/old response）保持旧逻辑不报错；若回包为单一 `revision`（旧接口/import 多 tender 不确定）**不得把该 revision 写到所有父行**（import 按 `tenderRevisions` 逐项处理，§6.4）。
  2. 主进程缓存 `upsert` 该 id：`payload` 合并响应对象对应字段（claim → `claim`；release → 删 `claim`；status → `followUp`；分析/反馈/导出更新对应状态与父行 revision；批注写同时更新批注缓存与父行 revision/archive 字段），合并 `revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason`（`archiveOverride` 只留 raw/忽略），仅当响应 revision ≥ 缓存 revision 时覆盖 revision/归档字段；**除非响应本身是完整详情（如未来详情写接口/明确的完整详情标记），写成功回填一律将 `detail_revision=NULL`（BLOCK 1）**；**不显示/不维护列表批注计数（P1 不做；服务端不返回、桌面不编造）**；详情/批注 tab 的已加载批注数由批注缓存长度推导（§6.2）。
  3. 广播 `radar-cache-changed`；渲染层 `updateItem`/`replaceSelected` 更新列表与详情，关闭确认模态并清对应草稿（只有成功才清批注草稿）；toast 结果（如 `已认领`/`已更新`/`批注已发布`）。
  4. `ETag` 响应头可选校验与 body revision 一致；不一致仅记日志，以 body 为准。
- **版本字段口径（已定）**：`revision` 只用于 `If-Match`/`ETag`/delta 与冲突判定；分析请求 `tenderVersion` 取 `contentVersion`（数值等于现有 `version`）；附件缓存键 `attachmentsVersion` 优先、缺字段回退 `v<version>`（§7.1）。保留断言「`tenderVersion != revision`」。

### 5.3 428 / 409 的 APP 内处理（禁止系统原生弹窗，不自动重试）

所有提示走 `shared/feedback`（`apps/desktop/shared/feedback/index.tsx:1-36`）与现有 `ConfirmModal`（`components/radar-forms.tsx:87-89`）；主进程不再弹任何 dialog（历史注释：`external-service-registration.ts:335-342`）；`state-banner` 只放常驻错误（契约 §9.7）。

| 错误 | 合并本地行 | 用户看到（文案草案） | 按钮 | 后续 |
|---|---|---|---|---|
| 409 `REVISION_CONFLICT` | **主进程共享 `applyConflictCurrent(accountKey, current)`**：用 `error.current` 精确字段（`id/revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason/deadline/followUpStatus/claimedBy/title/updatedAt/deletedAt`；精确键集按 contract §4，不追加显示名字段）patch 缓存行与详情展示，写 `detail_revision=NULL`，广播 `radar-cache-changed`；保留本地输入/草稿；触发**错误后自动补全至多 1 次** `GET /v1/tenders/:id` **不带 `If-None-Match`（必须 200）**补全详情，200 后才写 `detail_revision`；若 404 → 走 deleted | 常驻 `DecisionCard`（`tone=error`）：标题 `这条商机已被其他人更新`；明细 `最新版本 r{current.revision} · 状态 {状态中文} · 认领：{claimedBy 空→「未认领」；否则本地已有 ownerName 优先；无则「已认领（其他成员）」，不得渲染 userId 为显示名} · 更新于 {formatWhen(updatedAt)}`；正文 `你的操作没有提交，输入和草稿已保留。` | `刷新最新`（主动作，**用户新发起**一次不带 If-None-Match 的详情拉取并刷新界面，不自动提交，另计 1 次详情 GET，不占自动刷新 ≤1 预算） / `取消`（手动关闭，保留输入） | 用户点 `刷新最新` 后需自己重新点操作/确认（新 `Idempotency-Key`）；**绝不自动重放原请求**；若 current.deletedAt 非空改走 TENDER_DELETED |
| 409 `TENDER_ARCHIVED` | 同上用 `applyConflictCurrent` 置 `archiveState='archived'` 并更新归档字段、清 `detail_revision`；若缺 current 自动刷新详情 **至多 1 次**（不带 If-None-Match） | 切归档只读态；常驻 `DecisionCard`：标题 `这条商机已归档`；正文 `归档后仅支持结果回填、追加批注、提交反馈与导出；{动作名}没有提交。`（动作名映射：认领/取消认领/更新状态/生成团队详评/上传附件） | `知道了`（关闭卡，保持只读态） / `返回列表` | 不重试；按 §4.3 禁用对应入口；`won/lost` 回填仍仅 owner/管理员可用 |
| 409 `TENDER_DELETED`（或旧路径 404） | 调用 `applyConflictCurrent` 标记删除：写 `radar_tender_removed(reason='deleted')`（仅本地已有行）；删 `radar_tender` 行；清附件字节+索引+批注缓存；广播刷新；保留本项目 `project.json` | 详情切「内容已下线」：`这条商机已从平台删除，无法继续操作。已导入的标书项目仍可在本机打开。`；列表移除计数条 +1（仅已有行） | `返回列表` / `打开标书项目（本机）`（若已导入） | 不重试；不假报网络错 |
| 428 `PRECONDITION_REQUIRED` | **若带 `error.current`（与 409 同形状）用 `applyConflictCurrent` 合并、清 `detail_revision`、广播（同 409）；无 `current` 不合并**；然后触发**错误后自动补全至多 1 次**详情（不带 If-None-Match，200 后写 `detail_revision`）拿最新 revision；不自动重发写 | 常驻卡：标题 `需要先刷新这条商机再操作`；正文 `这次操作没有提交。请刷新最新内容后重新确认。`；有 `current` 时显示与 409 相同的摘要行（认领显示名按 `current` 规则 fallback）；记诊断 id（`requestId`） | `刷新最新`（**用户新发起**，另计 1 次详情 GET，不占自动刷新 ≤1 预算）/ `取消` | 不自动重发写；属于客户端状态漂移，日志上报 |
| 409 `IDEMPOTENCY_CONFLICT` | 无 | 常驻卡：`请求标识冲突，本次操作没有提交。`正文 `请重新发起这次操作。` | `知道了` / `取消` | 不自动；用户重新点击会用新 key |
| 403 `FORBIDDEN`（非授权/非作者/非 owner/非 owner 回填归档结果） | **动作级，不清缓存/不改 token（与读 GET 403 区分）**；若为批注写且提示非作者，刷新批注列表重算 `canEdit` | 常驻卡：标题 `没有权限执行这次操作`；正文用服务端动作语义：批注 `当前账号无权修改这条批注。`；一般状态/认领 `只有认领人或管理员可以更新这条商机。`；**归档结果回填专属：`只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`**；其它 `当前账号没有操作团队商机的权限，请联系管理员或切换账号。` | `关闭` | 不重试；**未认领归档行确认前固定提示（桌面实现选择，非契约强制要求；仅 `claimedBy` 为空 + 归档态，不按当前用户 id/角色；已认领行不显示）；普通成员提交 403 后展示专属文案，请求计数 1、不重试（不自动重发、不提供重试动作）** |
| 400 `VALIDATION_ERROR` | 无 | 常驻错误条/卡显示人话原因；保留输入 | `关闭` / 改完重试（新 key） | 不自动 |
| 429 / 5xx / 网络失败 | 无（保留缓存与草稿） | 常驻错误条 `提交失败：{原因}；{下一步}`（例 `平台服务出错（HTTP 503），稍后重试`）；网络失败用离线文案 | `重试`（同一请求体复用同一 `Idempotency-Key`，见 §5.4）/ `关闭` | 写不自动重试；离线/同步由协调器按 §3.7 预算重试（≤3，每次 1 HTTP）；不产生第二条提示 |

**冲突合并原则**：`error.current` 只覆盖服务端事实字段；不覆盖正在编辑的 `draft/anchor/editing`（现有批注草稿 state：`radar-detail.tsx:422-424`）与本地 `notes`；列表当前选中项、侧栏、筛选不因 409 重置。**计数口径**：错误后自动补全详情 ≤1 次（不含写请求本身）；用户点击 `刷新最新` 是新的用户发起请求，另计 1 次详情 GET；断言分别统计 `autoRefreshDetailCount` 与 `userRefreshClickCount`。

### 5.4 `Idempotency-Key` 与防连点（否定式验收核心）

**键与 gate 获取点（BLOCK 7 修正）**：

- **gate 只包裹实际发起写请求的函数**（`runWrite` / 批注发布 / 编辑保存 / 删除 / 导入批处理 / `exportOpportunity` 等），**不在打开确认模态时占 gate**；打开模态只捕获数据。
- **打开确认模态时**：将 `expectedRevision = target.revision`（编辑器/删除确认打开同样捕获；无捕获时按 §5.2 回退当前缓存 `radar_tender.revision`，无缓存先读详情）、`expectedArchiveState`、请求 body、以及**预生成的 `idempotencyKey = crypto.randomUUID()`**（长度 36 ✓ 1..128 字符）存入 `pendingWrite`；模态 cancel/Esc/点遮罩只清 `pendingWrite`，**不占 gate、不发请求、该 key 作废**；重新打开模态生成新 key。
- **主进程 header 注入**：按钮/界面写透传渲染层捕获的 `expectedRevision`（主进程只校验 `W/"<正整数>"` 格式并注入 `If-Match`，**不得用最新缓存 `radar_tender.revision` 替换传入值**；只在其缺失时才回退缓存/读详情）；模型工具写用缓存 `radar_tender.revision` 列（§5.7）；两者共用同一注入与「一次尝试一个 `Idempotency-Key`」。
- **`onConfirm` 顺序**：同步 `acquire(gateKey)` → 成功后才 `setPendingWrite(null)` 并调用 `runWrite(pending)`（或批注 POST）；若 gateKey 已在飞（双击/连点/其他入口并发），**立即 return 不关闭模态不发第二请求**；`finally` 释放 gate。请求层收到 `pending.idempotencyKey` 后**不得再自动生成新 key**（`writeRequest` 使用传入 key，见 §5.5）；同一尝试内的传输层重试复用同一 key（但 P1 写不自动重试，见 §3.7）。
- **失败重试 key 语义**：
  - 写失败（网络/5xx/409/403/400）后，UI 常驻错误/冲突卡保留失败尝试记录；用户点 `重试` 且请求体/目标未变、**未重新打开确认模态** → 复用失败尝试的同一个 `idempotencyKey`（新发送仍经 gate；新端点可幂等重放/返回首次结果，旧接口忽略 key 时靠 `If-Match` + gate 防重复；旧接口网络超时无法确认服务端是否已提交时，重试前先提示/刷新详情确认，不盲重发）。
  - 用户取消后重新打开模态、修改 body/状态值/批注内容、或重新确认 → **新 key**（旧 key 未发送或已废弃）。
  - 409 `REVISION_CONFLICT` / `TENDER_ARCHIVED` / `TENDER_DELETED` 后用户点 `刷新最新` 并再次确认 → 新 key。
- **旧接口 B4**：旧写（claim/release/status/feedback/export/share 等）服务端忽略 `Idempotency-Key`，**不依赖服务端去重**；P1 主进程/客户端均不自动重试旧写，靠 gate（同拍） + `If-Match`（lifecycle） + 人工刷新确认防重复（旧接口网络超时后提示先刷新确认）。新接口（批注新增/编辑/软删、`/admin` 归档/恢复/隐藏）强制 key 且服务端幂等；批量导入可选 key 但逐条 `sourceLocalId` 幂等。
- 每个写入口都必须过 `WriteGate`：`claim`/`release`/`status`/`feedback`/`export`/`cancel`/`generate`/`share`/`saveManual`/`saveNote`/`deleteNote`/新批注发布/编辑/删除/导入，以及模态确认按钮。已有 `submittingRef/cancelPendingRef`（`index.tsx:149-150`）与 `bid-importer` 守卫（`bid-import.ts:400-420` 等）保留并与 gate 合并；缺口项（`claim/status/feedback/export/share/saveNote/deleteNote` 现状仅 `busy`：`index.tsx:983-1006,869-884,1080-1097,856-868`）全部补同步占位。
- 按钮 `disabled` 只做视觉反馈（`busy` 仍可保留），**请求路径上的控制是 gate**（依据证据规则 §4「不可用≠置灰」`docs/design/evidence-rules.md`）。
- **计数口径**：连点 N 次 = 用户发起请求数 1、传输层实际写请求数 1（P1 写不自动重试）；同步 GET 自动重试由协调器独占（≤3，重建 ≤2，每次 1 HTTP，传输层 maxRetries=0），非同步 GET 由传输层单层 1+2；均不计入“用户发起次数”（§3.7 N6 预算）。
- 否定式断言（实现时测试）：同一拍对同一写入口触发 N 次（N=2/3/10，含双击 modal 确认、连点 select 改值确认、批注发布双击）→ 底层 transport 上该 action 请求数 === 1，且 `Idempotency-Key` 只出现 1 个；收到 409 后该 action 请求数仍 === 1（无自动重试）；等 promise settle 后再次点击 === 再 +1（gate 释放，新 key）。取消模态后再打开 → 旧 key 从未出现在任何请求、新确认使用新 key 且请求数 1；失败后点重试（同 body）→ 复用失败尝试的同一 key；失败后改 body/重新确认 → 新 key；双击取消不占 gate（另一写入口可正常发起）。

### 5.5 传输链与白名单修复清单（配合 §4.2）

1. `packages/connectors/src/tender-radar/types.ts:6-10` `TenderRadarWriteOptions` 增 `ifMatch?: string`；`:63-85` `TenderRadarError` 增 `current?` 与新 code 联合。
2. `packages/connectors/src/tender-radar/client.ts:392-409` `writeRequest` 合并 `If-Match` 头；`:338-343` `uploadAttachment` 合并而非覆盖 headers；`:61-66` `ERROR_CODES`、`:170-190` `mappedError` 支持新 code + `current`；`:148-168` 共享商机白名单不动。
3. `apps/desktop/agents/tender-radar/surface/api-client.ts:135-165` `wire` 已透传 headers（只删 `signal`），保留；`:68-115` `errorCode` 保留服务端 code/message/status/current、不把未知 409 压成 `CONFLICT`；`:310-330` `CODE_COPY` 增新码；`:371-403` `describeFailure` 处理新码。
4. `apps/desktop/electron/main/external-service.ts:139-142` `FORBIDDEN_HEADERS` 不含 `If-Match`/`idempotency-key`（现状已可透传，保持）；`:225-252` `validateRequest` 将 `idempotencyKey` 长度收紧为 1..128 `[A-Za-z0-9._:-]`（现为 1..200），校验 `If-Match` 格式（`W/"<正整数>"`）与 `Content-Type` 等；**`If-Match` 只做格式校验并原样透传，不得用缓存 revision 比较/替换/改写**；`:762-782` 解析服务端错误信封并保留 status/code/message/current；**`:735` 写请求（含带 key）不自动重试；同步 GET 由协调器传 `maxRetries:0`（§3.7 N6）**。
5. `apps/desktop/electron/main/external-service-registration.ts`：`exactKeys`（`:246`）与 **写前预检/契约优先级（BLOCK 8）**：
   - `tender.status` 放行 `['status','note']`（`:308`），校验 `note` 为字符串 ≤4000；
   - **新增 renderer actions 路径映射表**：

| 方法与路径 | action | body 白名单/校验 | 必填头 | 目标预检规则 |
|---|---|---|---|---|
| `GET /v1/tenders/:id/annotations` | 无（GET） | query `limit`/`cursor`；主进程透传 | 无 | 不预检目标（由服务端裁决 404/403） |
| `POST /v1/tenders/:id/annotations` | `annotation.create` | `exactKeys(['body','visibility'])`；body **先 trim 后** 1..20000 码点且 UTF-8 ≤80000 字节；visibility 缺省 `team` 只允许 `team` | `If-Match` 强制（打开确认模态时捕获的 `expectedRevision`，无捕获才回退缓存/先读详情）；`Idempotency-Key` 强制（1..128，一次尝试一个） | 有 `If-Match`/新接口：预检若 404/TARGET_UNKNOWN 不拦截，放行到服务端返回 428/400/404/409（TENDER_DELETED/REVISION_CONFLICT/…）；本地已禁归档） |
| `PATCH /v1/annotations/:id` | `annotation.update` | `exactKeys(['body'])`；body 先 trim 后 1..20000 码点且 UTF-8 ≤80000 字节 | `If-Match` 强制：**必须取渲染层打开编辑器时捕获并由请求传入的父 tender `expectedRevision`（无捕获才回退缓存 `radar_tender.revision`，无缓存先读详情）**；主进程只校验格式并原样透传；`Idempotency-Key` 强制（一次尝试一个） | path 无 tenderId：主进程从 `radar_annotation_cache(accountKey,id)` 反查父 `tender_id` **仅用于 non-blocking 目标复核**（找不到也不拦截、不能本地伪造 404/409/428）；**不得用缓存 revision 生成/校验/替换 If-Match**；缺失 header 交服务端按契约返回 428（或按 §3.0-7 优先级由服务端裁决） |
| `DELETE /v1/annotations/:id` | `annotation.delete` | 无 body（空体/`{}`） | 同上：`If-Match` 强制，**必须取渲染层打开删除确认模态时捕获并随请求传入的父 tender `expectedRevision`（无捕获才回退缓存 `radar_tender.revision`，无缓存先读详情）**；主进程只校验格式原样透传，缺失交服务端按契约处理；`Idempotency-Key` 强制（一次尝试一个） | 同上：缓存反查父 tender 仅 non-blocking 目标复核，找不到不拦截、不伪造 404/409/428；不得用缓存 revision 比较/替换 If-Match；缺失 header 交服务端 428/按优先级裁决 |
| `POST /v1/annotations/import` | `annotation.import` | `items` 1..200；每项 `exactKeys(['tenderId','sourceLocalId','body','createdAt'])`；sourceLocalId 1..128 字符集；body **先 trim 后** 1..20000 码点且 UTF-8 ≤80000 字节；createdAt **必填非空且 RFC3339 合法（接受 `Z`/偏移；空/非法本地预检跳过 `invalid` 不发送）** | `Idempotency-Key` 可选（有则 1..128）；无 If-Match | 不对单条 tender 预检拦截（不可见/已删/排除由服务端逐条 `skipped` 返回；`tenderRevisions`/`importedItems` 回包按 §6.4） |
| `GET /v1/me` | 无（GET） | 无 | 无 | 能力探测：返回 `capabilities:{lifecycle,delta,annotations,writeIdempotency}` 四布尔恒出现（contract v1.1 §3.0-8/§3.1#0）；旧服务端无该字段即 legacy；**对象存在时四布尔逐位门控（false 位禁用对应路径）**；403/401 按契约处理 |

   - **契约优先级与预检规则（BLOCK 8，按 v1.1 §3.0-7/§4 更新）**：① 鉴权/权限/可见性（401/403；有读权限但不可见/不存在 404）→ ② 新接口幂等重放（同键同体返回首次；异体 409 `IDEMPOTENCY_CONFLICT`）→ ③ If-Match 校验：新接口缺 If-Match → 428 `PRECONDITION_REQUIRED`（**可带 `error.current`**）；格式非法 → 400 `VALIDATION_ERROR` → ④ 删除/归档检查：软删（新接口或带 If-Match）→ 409 `TENDER_DELETED`；旧接口无 If-Match 按各端点现状；归档写矩阵 → 409 `TENDER_ARCHIVED`（带 `current`）→ ⑤ If-Match revision 不等 → 409 `REVISION_CONFLICT`（带 `current`）→ ⑥ 业务校验 400/409/403。**带 `If-Match` 的旧接口和所有新接口：写前 `validateTarget` 遇 404/TARGET_UNKNOWN 不得直接 fail 返回旧的 `TARGET_UNKNOWN`/预检 404**；只要路由/方法/头/body 格式合法，就放行到服务端由服务端按契约返回 428/400/404/409 `TENDER_DELETED`/`TENDER_ARCHIVED`/`REVISION_CONFLICT`；若主进程需要本地合成（例如无网络不可发），必须严格按上述优先级，不得用预检 404 替代 428/409。**PlatformOwner R1 最终顺序（已落 contract §3.1#9）：`analyses` 也以 ④ 归档检查先于 ⑤ `REVISION_CONFLICT` 为准；桌面本地已禁归档行新分析（请求数 0），若旧 UI 绕过仍保留双码防御（`REVISION_CONFLICT` 走冲突卡、`TENDER_ARCHIVED` 走归档只读卡），均不自动重试。**
   - **无 If-Match 的旧接口保留现状**：预检 404/TARGET_UNKNOWN 仍按旧行为拦截（向后兼容）；旧接口忽略 `Idempotency-Key`（B4）。
   - 目标二次复核（`:342-357`）：归档行不再在前置校验阶段误判；目标存在即可，归档禁止由平台返回 `TENDER_ARCHIVED`（客户端本地已先禁）；对带 If-Match/新接口的 404 同样不得提前失败（同上）；**PATCH/DELETE 批注的缓存反查仅 non-blocking 目标复核：缓存缺失也不拦截，不本地伪造 404/409/428；If-Match 只用渲染层传入的 expectedRevision 原样透传，缺失交服务端按契约 428/优先级处理**。
   - 工具写通路 `tenderRadarRemoteExecutor`（`:176-222`）：方案 A（§5.7）——**N2 二分**：legacy（capabilities 缺失/旧服务端无 revision）不带 If-Match；**`capabilities` 对象存在但 `lifecycle===false` 视为旧/禁用并发，不带 If-Match 且不要求先 GET 详情**；仅 `capabilities.lifecycle===true` 时缓存无 tender/无 revision 才先 `GET /v1/tenders/:id`（不带 If-None-Match，200 写 `detail_revision`）取 revision 再注入；`/v1/me` 未返回/失败（capability_unknown）不发起工具写/等能力确认，不得静默降级。每次尝试生成一次 `Idempotency-Key`（不重复生成），与按钮写共用同一套冲突语义，不要求模型传 `expectedRevision`；工具写 409/428 由主进程调用 `applyConflictCurrent` 并至多刷新一次详情，结果带 `error.current` 给模型/界面。
6. 渲染层新写 API 方法（connector client + api-client）：`createAnnotation`/`updateAnnotation`/`deleteAnnotation`/`importAnnotations`、`listAnnotations`、`getTenderDelta`、`getMe`（读 capabilities）、`listTenders` 扩展 query 类型（`archiveState/buyer/deadlineFrom/deadlineTo`）；写方法接受 `ifMatch`/`idempotencyKey` 选项，**传入 key 时不得再次自动生成**（`client.ts:392-399` 改为优先使用传入 key，缺失才生成）。
7. 新增 `normalizeTenderDelta`（不要复用只读 `items` 的 `normalizeTenderList`：`normalize.ts:223-225` 会丢 `removed/nextCursor/hasMore/syncToken`）；`normalizeTimelineItem` 扩展新 kind（含 `analysis`、可选 `shared` 与既有新 kind）与 `payload/edited/visibility`/`payload.deleted`（`normalize.ts:15,233-257`；`types.ts:293-310`），**保留旧四类 id 原字符串不重写，新事件连字符 id 正常消费**；`normalizeAnnotation` 新增；**`normalizeTender` 不解析列表批注计数（P1 不存在）；`current` 不解析显示名字段（不存在）**。

### 5.6 `status.note` 与归档结果回填

- 契约 §3.1#8：`POST /v1/tenders/:id/status` body `{status, note?}`，`note` ≤4000 字；归档行只允许 `status ∈ {won,lost}`，`note` 承载结果原因；非结果状态归档行 409 `TENDER_ARCHIVED`。
- 桌面 UI：`WhoFollows` 状态选择（`radar-detail.tsx:126`）与「下一步」状态（`:695`）在选择变更后打开确认模态（已有 `pendingWrite` 机制 `index.tsx:1377-1385,1569-1575`）：
  - 活跃行：标题 `更新跟进状态`；正文 `把跟进状态改为「{label}」，可附一条结果说明（≤4000 字）。不新建分析、不改商机其它内容。`；可选 textarea `结果说明（选填）` placeholder `例如：已中标 / 未中标原因、竞争对手…`（**不设 HTML 原生 4000 长度上限/不按 UTF-16 截断**；可设宽松上限如 8000 UTF-16 code units 或不设；提交前按 trim 后 Unicode 码点 ≤4000 校验阻断）；确认 `确认更新`。
  - 归档行且选择 `won/lost`：标题 `回填中标结果`；正文 `把结果回填为「{已中标/未中标}」；归档商机只能回填中标或未中标结果，其它状态不可改。` + 同样的说明 textarea；确认 `确认回填`。
  - 修改 `model.ts:1407-1432` `writeConfirmCopy('status')` 不再写「只改这一个字段」除非 note 为空且 UI 确实不显示 note；统一用上面的新文案。
- 提交后按 §5.2 回填 `followUp`、`revision`、归档字段；归档结果回填成功后详情保持只读态并更新状态显示。
- `status.note` 本地校验：提交前先 trim 去首尾空白，再按 **Unicode 码点（`[...note].length`）≤4000** 校验；超长在界面阻断（请求数 0）并显示 `结果说明不能超过 4000 字` 提醒；textarea 不设会按 UTF-16 截断的 4000 长度限制；服务端仍为准（契约 §3.1#8）。
- **归档结果回填权限（owner 裁定 2 / contract M-2，保持现状、平台不加豁免）**：`status` 需 owner 或 `CanClaimAny`；**桌面实现选择，非契约强制要求：未认领归档行（`claimedBy` 为空 + 归档态）在确认 `won/lost` 前固定提示 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（contract §7.2/§9.16 允许确认前自行提示，非强制；判断只凭 `claimedBy` 为空 + 归档态，不依赖当前用户 id/角色；已认领归档行不显示该通用提示）**；提交返回 403 时按 §5.3 展示同文案常驻卡，请求数 1、不重试（不自动重发、不提供重试动作）。

### 5.7 工具写通道（`tenderRadarRemoteExecutor`，方案 A 冻结；对齐 contract-v1 v1.1 §9.11 + 评审 §3 缺口⑤/B12）

- **适用入口**：主进程工具写通路 `tenderRadarRemoteExecutor`（`apps/desktop/electron/main/external-service-registration.ts:176-222`）发起的既有 tender 写（`tender.claim`/`tender.status`/`tender.generate_analysis`/`tender.feedback` 等）与新增批注写同理；工具本身不需要、也不要求模型传 `expectedRevision`/`idempotencyKey`。
- **If-Match 注入（N2 二分冻结；工具写专用，按钮写按 §5.2 捕获 expectedRevision）**：主进程在发写请求前从本地缓存表 `radar_tender.revision` **列**（不是 `payload_json.revision` JSON）取该 `tenderId` 的最新 revision，按 `W/"<revision>"` 注入 `If-Match` header；不读渲染层传入值、不信模型入参。① **legacy**（`capabilities` 字段缺失，旧服务端）→ 不带 `If-Match`（旧行为）；② **`capabilities` 对象存在且 `lifecycle === false`** → 视为旧/禁用并发，**不带 `If-Match` 且不要求先 GET 详情**（按旧并发语义直接发写请求）；③ **`capabilities.lifecycle === true`**：缓存有该 tender revision → 直接注入 `If-Match`；缓存无该 tender/无 revision → **先 `GET /v1/tenders/:id`（不带 `If-None-Match`，200 写 `detail_revision`）取 revision 后再注入 `If-Match`**，不得跳过并发校验发无头写；GET 403/404 按 §3.5/§4.4 处理并返回工具错误；④ **capabilities 未知**（首次 `/v1/me` 未返回/网络失败/尚未探测）→ **不发起工具写或等待能力确认**（返回 `CAPABILITY_UNKNOWN` 可重试提示），不得静默降级为 legacy；⑤ 仅 ①/②（明确 legacy 或 lifecycle=false）允许不带 `If-Match`。
- **Idempotency-Key 注入（不重复生成）**：主进程为**每次工具写尝试**生成一次 `crypto.randomUUID()` 作为 `Idempotency-Key`（1..128 字符）；同一尝试内的传输层重试**复用同一 key**（P1 写不自动重试，见 §3.7）；现有 `tenderRadarRemoteExecutor` 写请求与 `TenderRadarClient.writeRequest` 必须显式接收该 key、**不得再自动生成第二个 key**（`writeRequest` 传入 key 即用）；模型/用户重新发起则新 key。
- **共享冲突合并 helper**：主进程新增共享 `applyConflictCurrent(accountKey, current)`（按钮写与工具写共用，§5.3）：按 §5.3 字段集合 patch `radar_tender` 缓存行（`revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason/deadline/followUpStatus/claimedBy/title/updatedAt/deletedAt`；精确键集按 contract §4，无显示名字段；`deletedAt` 非空则转 tombstone并清附件/批注缓存），**将 `detail_revision=NULL`**，广播 `radar-cache-changed`（含 `reason`/`current`摘要）；工具写收到 409 或带 `current` 的 428 时由 `tenderRadarRemoteExecutor` 调用它，并触发**至多一次不带 `If-None-Match` 的详情刷新**（仅 200 写 `detail_revision`；404 转删除处理）；不自动重放写请求。
- **工具结果**：工具写错误结果带 `error.code`/`message`/`error.current`（409 与带 current 的 428 均合并/透出；无 current 的 428 仅触发刷新），并以结构化 conflict 摘要供模型/界面展示；409 `REVISION_CONFLICT`/`TENDER_ARCHIVED`/`TENDER_DELETED`/428/403/幂等冲突不自动重试；成功响应按 §5.2 回填缓存、`detail_revision=NULL`与 revision。
- **验收（对齐 contract §9.11；N2 二分）**：① 工具发起写时 header 含 `If-Match: W/"<radar_tender.revision 列>"` 与唯一 `Idempotency-Key`（同一尝试不出现第二个 key），模型入参不带两者也能工作；② 缓存 revision 落后于服务端 → 收到 409 后调用 `applyConflictCurrent` 更新缓存行与 `detail_revision=NULL`、广播 1 次、请求数保持 1、不自动重放；至多 1 次无 If-None-Match 详情刷新且 200 写 `detail_revision`；③ 428：带 current 时同 409 合并+广播+至多 1 次刷新；无 current 时至多 1 次无 If-None-Match 刷新；请求数均保持 1；④ **legacy（capabilities 字段缺失或旧服务端无 revision）→ 不带 `If-Match`；`capabilities` 对象存在但 `lifecycle===false` → 不带 `If-Match` 且不要求/不触发先 GET 详情（直接发唯一写请求）；`lifecycle===true` 且缓存无该 tender → 先 GET 详情（无 If-None-Match，200 写 detail_revision）再发带 If-Match 的唯一写请求（前置详情 1 次+写 1 次）；capability_unknown（`/v1/me` 未返回/失败）→ 不发起任何工具写（写请求数 0），不得静默降级**；⑤ 写成功回填后下一次工具写用新 revision；⑥ 工具写错误结果包含 `error.current`（409/带 current 428）并可被界面按 §5.3 渲染。

---

## 6. 批注（team 可见）

### 6.1 数据模型、权限与端点（对齐 contract-v1 §2.4、§3.2、§5）

- 平台表 `radar_annotation`；P1 仅 `visibility='team'`；**无雷达读权限 → 403 `FORBIDDEN`（全局闸）；有雷达读权限但 tender excluded/软删/不可见 → 404 `NOT_FOUND`**（契约 §2.4/§3.0-1/§3.2#19）；作者可编辑/软删（软删不物理删）；管理员隐藏走 `/api/v1/radar/admin/*`（桌面不调用）。
- 桌面只用 `/v1` 端点：
  - `GET /v1/tenders/:id/annotations?limit=100&cursor=`（契约默认 limit 50，桌面可传 100）→ `{items:[{id,tenderId,authorId,authorName,body,visibility,createdAt,updatedAt,editedAt,source,canEdit}], page:{hasMore,cursor?}}`，排序 `created_at DESC, id DESC`；归档 tender 可读；`updatedAt=createdAt`（创建时）；**分页上限 `limit=100` × `MAX_PAGES=10` = 1000（与单 tender 未软删上限一致）；若 10 页后 `hasMore` 仍为 true 或提前截断，不得将该批批注标记为完整（`tender_revision=NULL`/incomplete）**；响应无列表批注计数/无 total（契约 §2.1/§3.2#19）。
  - `POST /v1/tenders/:id/annotations`（`If-Match: W/"<parent revision>"` 强制 + `Idempotency-Key` 强制；body `{body, visibility:'team'}`；201 返回完整批注 + **同通用规则全集**（`revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason`））。
  - `PATCH /v1/annotations/:id`（强制 If-Match 父 tender revision + Idempotency-Key；body `{body}`；200 完整批注 + **同通用规则全集**）。
  - `DELETE /v1/annotations/:id`（强制 If-Match + Idempotency-Key；200 `{id,deletedAt}` + **同通用规则全集**）。
  - `POST /v1/annotations/import`（`Idempotency-Key` 可选；body `{items:[{tenderId, sourceLocalId, body, createdAt}]}` ≤200/批；body 先 trim 后 1..20000 码点且 ≤80000 字节；`createdAt` 必填且 RFC3339 合法（接受 `Z` 与 `±HH:MM` 偏移；空/非法由桌面本地预检跳过 `invalid` 不发送）；回 `{imported, importedItems:[{sourceLocalId,tenderId,id}], skipped:[{sourceLocalId,tenderId?,reason,existingId?}], tenderRevisions:[{tenderId,revision}], revision}`（**契约 v1.1 §3.2#23 冻结**：`importedItems` 按请求顺序且 `imported==len`；`tenderRevisions` 列每个受影响 tender 最新 revision；顶层 `revision` 仅提示/不用于父行回填）；无需 If-Match）。
- 上限本地预检：单条 `body` **先 `trim()` 去首尾空白，再按 trim 后字符串计**：**Unicode 码点**（`[...body].length`，不是 JS UTF-16 `.length`）1..20000 码点且 **UTF-8 字节数 ≤80000**（`new TextEncoder().encode(body).length`）；trim 后空串非法/拒绝发布（草稿则删键）；平台 MEDIUMTEXT 支持 20k 多字节/emoji，契约 §2.4/B7；单 tender 团队批注（未软删）≤1000 条；超出在发布前提示并禁用/报错，服务端仍为准；发布请求发送 trim 后正文。
- **权限判定**：只信服务端返回的 `canEdit`（contract §2.4/§3.2；`canEdit = authorId == 当前用户`）。渲染层拿不到平台 userId（`platform-session.ts:471-473`、`api-types.ts:584-618`），**不得**用邮箱/显示名或本地 OS 用户猜作者；`canEdit=false` 不渲染编辑/删除按钮。非作者直接调 API 返回 403 → 常驻错误卡 + 刷新列表（动作级，不清缓存/不改 token）；**批注读 GET 403（FORBIDDEN/ACCESS_DISABLED）→ 统一进 §3.5 整片权限收回**。

### 6.2 列表与详情展示

- **详情**（现有 `radar-detail.tsx:713,734`）：
  - 现有 tab id `personal` 保留（避免路由/测试破坏），标签从 `我的补充` 改为 `批注`；内容分两区：
    1. **团队批注（{N}）**：`团队成员可见` 标签；列表项显示 `authorName`、`formatWhen(createdAt)`、`editedAt` 非空时 `已编辑` 徽标、正文（保留换行，超长折叠 `展开`）；`canEdit ? [编辑][删除] : null`；空态 `还没有团队批注`；分页 `加载更多`（`page.hasMore` + cursor，按钮 disabled while loading）。
    2. **本机批注（{M}）**：保留现有 `仅保存在本机` 锁标签、本机新增/编辑/删除（现有 `saveNote/deleteNote`、`containsContactData` 拦截）；每条显示 `已导入`/`未导入 · 跳过：{原因}` 徽标（若 `syncState`）；顶部按钮 `导入本机批注到团队…`（仅 lifecycle 模式启用；legacy 模式禁用并提示 `当前平台不支持团队批注`）。
  - 批注草稿恢复：进入某商机若 `annotationDrafts[tenderId]` 存在，预填 composer 并显示状态行 `已恢复本机草稿（{时间}，仅本机保存）`；清空/发布成功后删草稿。
- **列表与详情计数（owner 裁定 10 / contract v1.1 §2.1）**：
  - **列表不显示批注计数**：服务端列表与 delta items **不返回**批注计数（P1 撤回）；桌面**不得编造未加载计数**、不得在列表显示 `批注 0` 或基于未加载猜测的数字；列表行不渲染批注数量 chip。
  - **详情/批注 tab**：仅在用户打开详情并切到批注 tab 后，基于实际 `GET /v1/tenders/:id/annotations` 拉取结果展示数量：`团队批注（{n} 条）` 当且仅当本次拉取完整（分页 `hasMore=false` 且未超 10 页/未截断）；若截断/未完整/加载中 → 显示 `团队批注（已加载 {n} 条）` 或加载中，不声称总数；未打开/未加载不显示任何数量。写/删/导入成功后按缓存中已加载列表增删并保持同样完整/已加载文案；服务端不提供 total/count，不维护本地 `annotation_count` 字段或跨列表计数。
### 6.3 发布 / 编辑 / 软删流程

- **新增**：composer textarea `写下团队可见的批注…`（**移除 20000 字符 HTML 原生长度限制（避免按 UTF-16 code unit 截断 20k emoji）；可设宽松上限如 80000 UTF-16 code units 或不设**；右下计数器按 Unicode 码点 `[...body].length` 显示 `{n}/20000`，不按 UTF-16 code unit）→ 点 `发布给团队`（离线时按钮 disabled，title `当前离线，联网后才能发布到团队`；先自动存草稿）→ 发布前对 body 先 trim 并校验 1..20000 码点且 ≤80000 UTF-8 字节（trim 后空串拒绝，超限本地阻断、请求数 0）→ 打开 `ConfirmModal`：标题 `发布团队批注`，正文 `发布后，所有有雷达读权限的团队成员都能看到这条批注，作者显示为「{当前用户显示名}」。`，提示 `取消不会发起请求。`，确认 `发布给团队`；打开模态时捕获 `expectedRevision = 父 Tender.revision`（背景 delta/详情刷新不更新；无捕获才回退缓存 `radar_tender.revision`/先读详情）并预生成 `idempotencyKey` 存入 pending 写（按 §5.4）；`onConfirm` 同步 acquire `WriteGate`（key `annotation-create:{tenderId}`）后才关闭模态并发 POST；主进程只校验并注入传入的 expectedRevision，不替换为最新缓存；成功清草稿、把新批注插入团队列表顶部、更新父行 revision/archive 字段；失败保留草稿并按 §5.3 处理。
- **编辑**：仅 `canEdit`；点击 `编辑` 把正文载入编辑器（inline 或复用 composer，带 `正在编辑团队批注` 标记与 `取消`），**打开编辑器时捕获父 tender `expectedRevision` 作为本次编辑上下文**；点 `保存修改` → `WriteGate` `annotation-edit:{id}` 发 PATCH（`If-Match` 必须用编辑器打开时捕获的父 `revision` 并随请求传给主进程原样透传，无捕获才回退缓存 `radar_tender.revision`/先读详情；保存时若缓存 revision 已前进，仍按旧 `expectedRevision` 提交，冲突交给 409 处理；主进程不替换为最新缓存）；成功更新列表项与父 revision；409 保留草稿，冲突卡 `刷新最新` 后合并服务端最新列表但保留草稿文本，用户再保存。（编辑不弹确认，因为已显式点保存；按钮仍 gate。）
- **软删**：仅 `canEdit`；点击 `删除` → 打开 `ConfirmModal` 标题 `删除批注`，正文 `删除后团队成员将看不到这条批注。`，**打开模态时捕获父 tender `expectedRevision` 作为本次删除上下文**，确认 `删除批注`；`WriteGate` `annotation-delete:{id}` 发 DELETE（`If-Match` 必须用删除确认模态打开时捕获的父 `revision` 并随请求传给主进程原样透传，无捕获才回退缓存 `radar_tender.revision`/先读详情；缓存前进仍按旧值提交交 409；主进程仅校验/注入不替换，Idempotency-Key 一次尝试一个）；成功从列表移除、更新父 revision、toast `批注已删除`；404（已删/不可见）刷新列表并提示 `这条批注已不存在`；读 403 进 §3.5，写 403 动作级卡。
- **归档商机**：以上全部允许（契约 §7.2）。

### 6.4 批量导入本机批注（幂等 / skipped 文案）

**入口与范围**：

- 首次登录迁移模态（§2.3）的主按钮 `归属到当前账号` **只复制本机数据（不发导入请求）**；复制成功后若存在可导入批注，自动打开独立的导入确认模态（下方标题/按钮），用户点 `导入到团队` 才发 `POST /v1/annotations/import`；取消/`仅保留本机` 不发请求（统一流程与测试选择器：`归属到当前账号` → 复制模态，`导入到团队` → 导入确认模态）。
- `批注` tab 的 `导入本机批注到团队…`：对本机 `overlays` 中 `syncState` 为空/`local` 的批注发起；`syncState='skipped'` 的条目不自动重试（用户可点 `重试跳过项` 显式重发）；`syncState='imported'` 跳过。
- **只导入当前用户可读平台商机的批注**（active/archived；本地私有 `manual` 商机批注留本地不迁，契约 §9.3）。实现：以本地 `manual` id 集合排除手动商机；其余按缓存中存在的 tender 过滤（缓存没有的由服务端 `tender_not_visible` 兜底，不本地猜测不可见）。`sourceLocalId = note.id`（现有 `note-<uuid>`：`index.tsx:861`；满足 `[A-Za-z0-9._:-]{1,128}`）；`createdAt` 发送前校验必须非空且 RFC3339（接受 `Z`/偏移；现有 `parseNote` 允许空串、`toISOString()` 输出 `Z` 合法，**空/非法本地预检跳过为 `invalid` 不发送并保留本地内容**）；**不发送 anchor/basedOn**（平台不落，契约 §2.4）。
- 分批：按 ≤200 条/批；每批一个 `Idempotency-Key`；每批经 `WriteGate`（key `annotation-import:{accountKey}`）单飞，重复点击不重复发批。
- **确认模态文案**：标题 `导入本机批注到团队`；正文 `本机有 {N} 条可导入批注，分布在 {M} 条商机上。导入后归属当前账号 {email}，所有团队成员可见；已导入的不会重复创建。锚点与基于版本只保留在本机。`；按钮 `导入到团队` / `仅保留本机` / 关闭。
- **响应处理**：`{imported, importedItems:[{sourceLocalId,tenderId,id}], skipped:[{sourceLocalId,tenderId?,reason,existingId?}], tenderRevisions:[{tenderId,revision}], revision}`（contract v1.1 §3.2#23 冻结）：
  - 成功导入映射：直接用 `importedItems` 数组按 `sourceLocalId → {id, tenderId}` 建映射（`importedItems` 按请求顺序且 `imported==importedItems.length`；每项自带 `tenderId`），把对应本地 note 写 `platformNoteId=id`、`syncState='imported'`、`importedAt`；**不再按内容/正文+作者+createdAt 匹配猜 `platformNoteId`**，也不再为此额外刷新 annotations 列表。若某源条目既不在 `importedItems` 也不在 `skipped`（防御），保持 `local` 状态并记诊断，不猜测、不自动重试。
  - 多 tender revision 消费：**不得把顶层 `revision`（仅提示/本次最大）写到任何父行**；按 `tenderRevisions` 逐 `{tenderId,revision}` 写对应行 `revision`、更新响应中的归档/附件字段并 `detail_revision=NULL`；`GET annotations`/批注 tab 的已加载列表按 `importedItems` 的 `tenderId` 合并新增项；不存在/未影响 tender 不改。
  - 顶层 `revision` 仅用于界面提示/日志，不参与父行 revision 回填。
  - 每个 skipped 条目按 `reason` 映射本地 note 的 `syncState='skipped'`、`skipReason=reason`；**保留本地内容**；`duplicate` 带 `existingId` 时直接写 `platformNoteId=existingId`、`syncState='imported'`（视为已导入，不显示为错误）。

**skipped 文案表（按契约冻结枚举）：**

| `reason` | 本地状态 | 展示文案（列表/汇总，逐字可用） |
|---|---|---|
| `duplicate` | `imported`（写 `existingId`） | `平台已有这条批注，未重复创建`（归入已导入/提示，不算失败） |
| `tender_not_visible` | `skipped` | `商机当前不可见（不存在或无权限），批注保留在本机` |
| `tender_deleted` | `skipped` | `商机已从平台删除，批注保留在本机` |
| `tender_excluded` | `skipped` | `商机已被平台排除，批注保留在本机` |
| `invalid` | `skipped` | `内容不符合平台要求（空、超过 20000 字或 80000 字节、超过 1000 条上限、时间或标识非法），批注保留在本机` |
| 其它/未知（防御） | `skipped` | `平台未说明跳过原因（{reason}），批注保留在本机` |

**结果展示**（渠道 4「要读明细」用 `PayloadDialog` 或常驻 `DecisionCard`，不用会自动消失的 toast；`feedback/index.tsx:1-36`、`DESIGN.md:100-135`）：

- 标题 `本机批注导入结果`；摘要行 `已导入 {imported} 条；跳过 {skippedTotal} 条`；明细按 reason 分组：`商机已从平台删除：2 条` 等，可展开列出每条 `商机标题 · 源时间 · 原因`；底部提示 `跳过的批注仍保留在本机，不会自动重试。`；按钮 `关闭` / `重试跳过项`（仅当 skipped 中有可重试原因且用户主动点击；重试沿用同一 sourceLocalId，服务端幂等）。
- 禁止把 skipped 说成已导入（证据规则 §0b）。若整批 400/401/403/网络失败：保留所有本地 note 原状态，常驻错误卡 + 重试（同 key）。

### 6.5 与父行 revision 的刷新联动

- 事实：子资源变化（批注/反馈/分析/导出/附件/归档）只由父 tender `revision` 带出（contract §6.5）；delta 不返回批注。
- 已定：批注列表/详情 P1 无 ETag（平台确认），桌面按父行 `revision` 变化联动拉取正确，不依赖 304；若后续平台补 ETag 再按 §3.6 边界消费。
- 缓存中 `radar_annotation_cache` 每行带 `tender_revision`（拉取时父行 revision）。
- 触发规则：
  1. 打开详情/切到 `批注` tab：若本地无该 tender 批注缓存，或缓存 `tender_revision IS NULL`（不完整）或 `tender_revision != tender.revision` → 拉一次 `GET /v1/tenders/:id/annotations?limit=100`（分页循环 `MAX_PAGES=10`，最多 1000）；**全部页完成且未超过上限/未截断**才写入缓存并记 `tender_revision = tender.revision`；若 10 页后 `hasMore` 仍 true、中途失败或期间父 revision 又变，将 `tender_revision` 置 NULL（incomplete）并保留已知批注展示为「已加载部分」；不把截断数据标成完整（不影响编辑/删除权限以服务端 canEdit 为准）。若此次拉取期间父 revision 又变，丢弃完整标记并下次再拉一次，不循环。
  2. 当前详情打开时收到缓存广播该 tender `revision` 变大（来自 delta 或别处写）：若 `批注` tab 可见或用户正在查看批注，自动刷新一次该商机的批注列表与详情（`detailRevision+1`，现有机制 `radar-detail.tsx:474,487-493`）；保留草稿/编辑中文本；若拉取失败显示持久小错误 `批注刷新失败` + 手动重试，不阻塞详情其他区。
  3. 自己写批注成功：写响应返回新父 `revision`；直接用响应更新批注缓存项并写 `tender_revision=response.revision`，无需再拉列表。
  4. 批注接口 404/403：404 若父行缓存仍显示存在，触发一次详情刷新确认是否已删除/不可见；**批注读 GET 403（`FORBIDDEN` 或 `ACCESS_DISABLED`）统一进入 §3.5 整片权限收回分支（清该账号元数据/附件索引字节/syncToken、置 forbidden、不清登录令牌），不得保留可浏览批注缓存只读**；**写批注 403 仍为动作级错误卡、保留输入、不清缓存、不改 token、不自动重试**。
- 时间线同理由父 revision 触发刷新（现有 timeline effect 依赖 `item.id` 等：`radar-detail.tsx:487-493`，P1 增加 `revision` 依赖并限一次/revision；不自动重排服务端顺序）。

### 6.6 离线草稿

- 输入变化 400ms 去抖调用主进程本地 action `radar.annotation.draft.save`，写入当前账号桶 `annotationDrafts[tenderId] = {annotationId?, body, updatedAt, baseRevision}`；显示 inline 状态 `草稿已保存到本机 · {HH:mm}`（固定文案，不抖动布局）。
- **草稿校验/隐私（BLOCK 15 + 非阻塞）**：键 tenderId `safeLocalId`；body **先 `trim()`，再按 trim 后结果计** Unicode 码点 1..20000 **且 UTF-8 字节数 ≤80000**（trim 后空串 → 删除草稿键而非存空；非空保存 trim 后正文）；`baseRevision` 非负安全整数；`updatedAt` RFC3339；`annotationId` 可选 safe id；单 store ≤1000 条；**沿用 `containsContactData(body)` 隐私拦截**（与本地批注一致，命中返回 `CONTACT_DATA_DENIED`，不落盘且保留旧草稿，文案 `批注不能包含联系人或电话`）；主进程 `parseLocalStore`/`normalize`/`PersonalStoreData` 均放行并校验（§2.3）。
- 断网/离线：composer 可编辑并持续存草稿；`发布给团队` 禁用（title `当前离线，联网后才能发布到团队`）；本地批注仍可正常保存/编辑（纯本机）。
- 账号切换：读对应账号桶草稿；看不到其他账号草稿；登出后账号桶不可见但不删除；缓存重建（`SYNC_TOKEN_INVALID`）不触碰用户桶，草稿保留（§3.5）；身份未确认（§2.3）时不写草稿（拒绝 `IDENTITY_UNCONFIRMED`）。
- 发布成功/批注删除成功：调用 `radar.annotation.draft.delete` 删除对应草稿；发布失败/409：保留草稿并在冲突卡关闭后仍在输入框。

---

## 7. 附件

### 7.1 缓存键、版本与回退

- 冻结键：`<tenderId>/v<attachmentsVersion>/<attachmentId>.<ext>`（contract §2.1；`ext` 规则沿用现状：取文件名最后一个 1..8 位字母数字扩展名，否则 `bin`，`index.tsx:121-124`）。
- 账号路径（BLOCK 14）：`agent-data/tender-radar/<principal>/radar-cache/accounts/<accountKey>/attachments/<tenderId>/v<attachmentsVersion>/<attId>.<ext>`；账号根 `radar-cache/accounts/<accountKey>/attachments/` 后的相对键严格等于契约冻结字面 `<tenderId>/v<attachmentsVersion>/<attId>.<ext>`。回退（缺 `attachmentsVersion`）同路径将 `v<attachmentsVersion>` 换为 `v<version>`。
- 字段判定：
  ```
  const ver = typeof item.attachmentsVersion === 'number' && Number.isFinite(item.attachmentsVersion)
    ? `v${item.attachmentsVersion}`
    : `v${item.version}`;   // 字段缺失/非数字 → 回退旧口径 v<version>
  ```
  字段存在为 `0` 也用 `v0`（不把 0 当缺失）；`undefined/null` 才回退。
- `TenderAttachment` 只加不改（现状 `types.ts:170-183`）；`attachments[]` 只含未 superseded 行（contract §2.1）；`superseded` 下载 404。**contract §9.4 最终口径（追加口径 ②）：`attachmentsVersion` 变化后旧键不再作为当前缓存命中键；旧副本不强制删除，按 §7.2 配额策略保留或清理（活跃 `KEEP=1`；归档配额内保留为本机已下载副本）。**
- 版本字段口径（已定，与 §5.2 一致）：附件键只用 `attachmentsVersion`（缺字段/非数字回退 `v<version>`）；分析请求 `tenderVersion` 用 `contentVersion`（数值=现有 `version`）；`revision` 不参与附件键/`tenderVersion`，只用于 If-Match/ETag/delta。
- `transform` 透传：`normalizeTender` 顶层 `{...source}` 会保留新字段（`normalize.ts:201-221`），但 `surface/personal-store.ts` `normalizePrivate` 只保留 `id/name/contentType/parseStatus/size`（desktop-spike §4.1），若共享本地记录携带附件新字段需同步放行；`types.ts` Tender/Attachment 增 optional 字段（`revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason` 等）。

### 7.2 缓存索引、旧路径迁移与清理策略

- 读写流程（主进程/渲染协作）：
  1. 查 `radar_attachment_cache` 当前 `(accountKey,tenderId,attId,attachmentsVersion)`（回退时 version=-1 且 path 为 legacy）；命中 → 读 agent-data bytes，更新 `last_access_at`；失败（文件丢失）→ 删索引行、继续网络取。
  2. 未命中 → `GET /v1/tenders/:id/attachments/:aid`（renderer 现有 `getTenderAttachment` 走主进程；按字节返回）；≤2MB（现状 `index.tsx:1366`）写入新键并 upsert 索引；>2MB 不落盘（现状行为保持），只返回本次字节。
  3. 成功写入新版本后：同一 `(account,tender,attId)` 的其他版本行/目录按清理策略处理（见下）；归档商机豁免自动清理；**旧版本键不再作为当前缓存命中键（只按新 `attachmentsVersion` 键读取/回退），旧副本按配额保留或清理（不删当前命中键以外的强制清理）**。
- **旧路径迁移（BLOCK 14）**：
  - 旧键 `radar-cache/attachments/<tenderId>/v<version>/<attId>.<ext>`（无账号前缀，现状 `index.tsx:121-124`）是**未归属旧路径**。
  - 首次命中归属规则：仅当当前账号 `confirmed`（有 accountKey，非 unconfirmed）时，读旧键字节 → 写入当前账号根的回退键 `radar-cache/accounts/<accountKey>/attachments/<tenderId>/v<version>/<attId>.<ext>` → upsert `radar_attachment_cache`（`attachments_version=-1` 表示 legacy fallback）→ 删除旧无账号键；若当前已是 lifecycle 且已知 `attachmentsVersion`，旧 `v<version>` 字节**不直接当新键内容**（无法证明同一内容），仅在下一次网络成功取回后按新键写入。
  - 身份 unconfirmed 时**不读取**旧无账号路径；legacy 模式仅当账号 confirmed 才可命中归属，绝不跨账号复用未归属路径；登出/切换删除所有残留旧无账号路径（`radar-cache/attachments/**`）；归档商机的旧无账号路径在首次命中时同样迁移到当前账号根，不留在共享旧路径。
- **清理策略（确定性常量，BLOCK 9 修正配额）**：
  - 常量（单账号）：`ATTACHMENT_CACHE_MAX_BYTES = 512 * 1024 * 1024`（非归档配额）、`ATTACHMENT_ARCHIVE_MAX_BYTES = 256 * 1024 * 1024`（归档副本配额）、`ATTACHMENT_TOTAL_MAX_BYTES = 768 * 1024 * 1024`（最终总量硬上限）、`ATTACHMENT_CACHE_MAX_FILES = 2000`、`ATTACHMENT_OLD_VERSION_KEEP = 1`（活跃商机额外保留历史版本数；归档商机不受此限但受归档配额约束）。
  - 触发：每次成功写入新附件后、应用启动后台空闲一次、账号登出（清该账号全部）、`deleted/excluded` removed（清该商机全部）。
  - 规则（顺序固定）：
    1. 对同一 `(account,tender,attId)`：非归档商机当前 `attachmentsVersion` 之外的历史项若超过 `KEEP`，从最旧 `downloaded_at` 开始删索引+字节（优先删 `superseded=1`）；归档商机保留旧版本（仍受规则 3 配额）。
    2. 活跃（`archived_owner=0`）超配额/文件数：先按 `last_access_at` 升序驱逐非当前版本/superseded 项，仍超则驱逐最久未访问活跃项；**非归档总字节 ≤ `ATTACHMENT_CACHE_MAX_BYTES`**。
    3. 归档（`archived_owner=1`）优先级低于活跃项：只在活跃项清理完仍使总量超过 `ATTACHMENT_TOTAL_MAX_BYTES`，或归档总量超过 `ATTACHMENT_ARCHIVE_MAX_BYTES` 时，按 `last_access_at` 升序驱逐归档中**非当前/已 supersede 的旧副本**；仍超则驱逐归档最久未访问项（含当前副本）。归档不是“永不驱逐”，而是“优先级低于活跃项、超归档配额才清”。
    4. **最终总量硬约束**：每次清理结束后 `Σ索引 size_bytes ≤ ATTACHMENT_TOTAL_MAX_BYTES` 且文件数 ≤ `ATTACHMENT_CACHE_MAX_FILES`（验收 #33 断言最终总量不超上限）；记录清理日志（数量/字节，不含路径明文以外的敏感信息）。
    5. 旧无账号路径目录：非归档/归档均在首次命中迁移后删除旧键；登出/切换删除全部残留无归属路径（`agentDataList` + `agentDataDelete`，主进程执行；`ipc.ts:388-410`）。
    6. 平台 `attachments[]` 在某 `attachmentsVersion` 不再包含某附件（supersede/删除）时，把该 tender 对应缓存行标 `superseded=1`；非归档按规则 1 可清，归档保留作为「本机已下载副本」展示（受规则 3 配额约束）。
- 为什么用索引表而不是继续裸文件：现状无索引、无失效/清理/账号隔离（desktop-spike §4.1，`index.tsx:121-124,1353-1373`）；索引让归档历史可读、容量可控、删除/登出可回收。

### 7.3 supersede 与归档后仍可读

- 契约：`clearAttachments` 从硬删改为标 `superseded_at`；详情 `attachments[]` 只返回未 superseded；`GET /v1/tenders/:id/attachments/:aid` 对 superseded 返回 404；归档行仍可下载未 superseded 附件（contract §2.1、§6.4 platform-design、§7.1）。
- 桌面行为：
  - 商机归档：附件缓存行标 `archived_owner=1`；默认保留（受 §7.2 归档配额约束）；详情仍能打开当前附件（缓存或下载 200）；已下载的旧版本在附件 tab 底部「本机已下载副本」区列出（来自索引 `superseded=1` 或旧 attachmentsVersion），可预览/打开/保存到本机，标签 `平台已替换/清空 · 本机副本`，不请求网络。
  - 归档 + clearAttachments supersede：平台 `attachments[]` 变为空或减少；桌面仍显示本机副本（若曾下载且在归档配额内）并说明 `平台已清空该附件；本机保留了此前下载的副本`；未下载过或本机副本已被配额驱逐时无法补下载（显示 `平台未提供该附件（已清空或已替换）`，不是网络错误）；归档未 superseded 的当前附件被配额驱逐后仍可重新下载（服务端 200）。
  - 活跃商机 supersede：当前附件列表按平台；旧版本本机副本按 §7.2 清理，不主动弹提示；用户若正打开预览，本次字节继续可用。
  - 删除/排除：按 §3.4/§6.5 清该商机全部缓存（含字节）。
- 解析完成导致 `attachmentsVersion+1`（契约 §6.4，已定：契约冻结不回退；P2 再谈 `contentHash`）：桌面按新键重取一次（首次打开时），**不允许擅自复用同键/旧字节**；因为无 content hash 证明字节相同，不跨版本复用旧字节（证据规则）。验收断言覆盖「版本 bump → 新键 miss 重取」。

### 7.4 界面文案修正（契约 §9.5）

- `apps/desktop/src/shell/PlatformSection.tsx:304`：`实时取，不下载到本机` → `团队附件按版本缓存在本机`；`:308`：`商机列表与公告原文都在打开时实时取用，本机只留「默认选哪个数据集」这一个选择。` → `商机列表与公告原文在打开时从平台实时取用；团队附件为加速预览会按内容版本缓存在本机（按账号隔离，可在失效或退出时清除）；我的批注与手动商机只保存在本机。`
- `apps/desktop/agents/tender-radar/surface/components/radar-detail.tsx:741`：`团队附件首次打开会读取一次，小于 2 MB 的文件随后缓存在本机。` → `团队附件按当前内容版本缓存在本机（小于 2 MB）；平台更新或归档后会重新读取。`
- 归档附件区追加状态行 `已归档 · 附件只读；平台清空或替换后，本机已下载副本仍可查看。`

---

## 8. 商机 → 标书项目归属（owner 已拍板：平台账号资产）

**owner 最新拍板（已定）**：标书项目 = **平台账号资产**（**仅适用于 `source?.kind === 'tender-radar'` 的雷达导入项目**；无 `source` 的手动/历史项目保持现有可见性，不按账号隐藏、不列入未归属认领列表），归属以 `project.json.source.accountId` 为准；默认不跨账号可见、不跨账号判重、不跨账号共享/导出；旧 `local` 雷达导入项目登录后可在 APP 内「本机未归属项目」入口逐项/批量认领到当前账号（APP 内 `ConfirmModal`，非原生弹窗；**§8.4 专用 fenced 原子写为例外**；失败回滚保留 `local`；取消不写）；当前账号已有同 `targetTenderId` 项目时明确判重冲突提示，不自动新建/覆盖。

### 8.1 数据模型（`project.json.source`）

现状：`ProjectSource = { kind:'tender-radar'; targetTenderId:string; importedAt:number }`（`apps/desktop/shared/bid-project/project-store.ts:48-53`）；`normalizeSource` 只重建这三字段（`:171-180`）；主进程 `sourceTag` 只读三字段（`apps/desktop/electron/main/chat-session-titles.ts:170-183`）；任何新增字段会在下一次读/列表投影被丢掉（desktop-spike §5.1）。P1 设计（**contract v1.1 §9.15 冻结**）：

```ts
export interface ProjectSource {
  kind: 'tender-radar';
  targetTenderId: string;          // 唯一判重键，不变
  importedAt: number;              // epoch ms
  accountId?: string;              // 平台 userId；缺省/空视为 'local'（待认领）
  snapshot?: {                     // 桌面本地结构，平台不解析/校验/回传；不混入归档等动态状态
    title: string;                 // 平台原始标题（不截断；展示截断由 UI 处理）
    buyer?: string;                // 平台原始 purchaser
    deadline?: string;             // 平台 RFC3339 原值（含本地偏移也可；无则省略/null）
    contentVersion?: number;       // = 平台 contentVersion（B9：不用 tenderVersion 名）
    fetchedAt: number;             // epoch ms，导入核实时刻
  };
}
```

- `normalizeSource` 保留 `accountId`（非空 trim 字符串）与 `snapshot`（按字段白名单/类型保留；缺字段或非法按缺失，不编造、不丢整个 source）；`sourceTag` 保留同样字段（供项目列表缓存/判重）；`newProject`/`writeProject` 仍为唯一构造/写路径（`project-store.ts:12-17,183-199`），**唯一例外是 §8.4 项目认领的专用 fenced 原子写：不经过 `writeProject`，复用/扩展 `workspaceWrite` 的 temp+rename 语义并保留 Admission/审计，确保除 `source.accountId` 外 `updatedAt`/`progress` 等字段不变（N7）**。
- **旧项目兼容与手动项目（N4）**：仅 `source?.kind === 'tender-radar'` 的雷达导入项目参与账号归属/认领——无 `accountId` → `effectiveAccountId(source) = source?.accountId?.trim() || 'local'`；**读时不重写旧 `project.json`**，仅在用户显式认领时原子写 `accountId`；无 `source` 的手动/历史项目 `source` 为空，不计算 `accountId`、**不按账号过滤隐藏、不列入「本机未归属项目」、不可认领**，保持现有跨账号本机可见性（**契约 §9.14 标书项目=平台账号资产；无 `source` 的手动/历史项目例外已写入 §9.14，本文一致**）；旧项目缺 `snapshot`/字段 null 中性降级（`来源：招标雷达（本机项目）` 或仅显示已有字段，不编造标题/采购人/截止、不阻塞打开、不触发迁移失败）。
- `snapshot` 写入点：仍只在 `importTenderHandoff` 构造 `project` 的唯一提交点（`tender-handoff.ts:383-406`），数据来自主进程核实过的 `GET /v1/tenders/:id` 响应（`bid-import.ts:355-375`）；与顶层 `name/client/deadline` 分开，用户改顶层不影响 snapshot；`deadline` 不自动转日期串（存原 RFC3339，展示按本地时区）。

### 8.2 写入/读取/判重/缓存隔离

- **写入**：导入由主进程 `bidImportTender`/`importTenderHandoff` 完成；`accountId` 由主进程 `resolveAccount()`（§2.3）取：`confirmed` 写当前 `platformUserId`；仅无票 loggedOut/local 写 `'local'`；`unconfirmed` 时拒绝导入（错误 `IDENTITY_UNCONFIRMED`，不写任何文件/不写 local 桶，文案 `当前账号尚未确认，请联网后重试`）；**渲染层不传/不可伪造 accountId**（沿用主进程唯一提交点 `ipc.ts:3110-3130` 的 `sparkii:bidImportTender` 路径）。`snapshot` 取响应 `title/buyer/deadline/contentVersion/fetchedAt`（`contentVersion ?? version` 兼容旧响应；`fetchedAt`=导入时）。
- **判重/查找**：`sparkii:bidImportLookup`（`ipc.ts:3449-3475`）与 `bidImportLookupBatch`（`:3478-3504`）现扫描该 profile 全部会话的 `project.json`；改为**仅对 `source?.kind === 'tender-radar'` 的雷达导入项目**匹配 `effectiveAccountId(hit.source) === currentAccountKey`（当前账号 `platformUserId`，无票 local 为 `'local'`；`unconfirmed` 不返回任何项目）；无 `source` 手动项目不参与 `bidImportLookup`（它本就没有 `targetTenderId`，也不按账号隐藏）；`findLatestBySource/Batch` 过滤回调带 account 条件（`chat-session-titles.ts:289-320` 调用点），返回结果不泄漏其他账号项目名/状态；未归属 `local` 雷达项目只在认领入口可见，**默认不被当前账号判重命中**（认领前不自动复用/不自动新建，认领成功后命中）。
- **标书项目列表与导出（N4 修正；contract §9.14 标书项目归属 + 手动/无 source 项目例外口径，本文一致）**：项目行来自 `project.json`/缓存；**按三类归属处理**：① `source?.kind === 'tender-radar'` 且 `effectiveAccountId === currentAccountKey` → 当前账号可见；② `source?.kind === 'tender-radar'` 且 `effectiveAccountId === 'local'` → 仅在「本机未归属项目」认领入口显示，不进当前账号列表/判重/导出；③ **无 `source` 的手动/历史项目 → 保持现有可见性，所有已登录/未登录账号的项目列表均可见并可打开/编辑，不按账号过滤、不列入未归属列表、不可认领**（不得出现「被过滤消失又在未归属列表不可认领」死区）；列表缓存 `project-list-cache`（`project-list-cache.ts:26`）全局 key `bw:project-list:cache:v1` 改为账号作用域 `bw:project-list:cache:v2:<accountKey>`，升级时丢弃 v1（可重建），登出/切换清/换 key；**不提供跨账号共享/导出入口**：导出按钮只对当前账号的雷达导入项目可见项目可用，手动项目仍按现有本机导出逻辑；平台不接收项目分享。本地文件导出仍由用户主动选择保存位置，不属于跨账号共享功能。
- **实现前检查项（审计入口）**：① `sparkii:bidImportLookup` / `bidImportLookupBatch` 及 `findLatestBySource/Batch`（仅雷达导入项目按账号匹配，手动项目不受影响）；② `bw:project-list:cache:v1` →账号作用域键读写/失效；③ `bid-writing` 项目列表渲染/扫描（保留无 source 手动项目）；④ `App.tsx`/会话标题/最近项目等派生缓存；⑤ 登出/切换清渲染态与账号缓存；⑥ 认领成功后渲染层 `forgetCachedProject` + 刷新 list/lookup。审计结果作为 P1-6 验收前置清单（§10.1、§10.2 #35 等）。

### 8.3 打开已有项目零网络 / 404-403 降级

- **零网络证据**：`openProject`（`apps/desktop/agents/bid-writing/surface/index.tsx:2487-2530`）只做 `listChatSessions` → 必要时 `createSession` + `ensureSkeleton` → `openConversation` → `setActiveProject`，不调用任何 `/v1/tenders`；雷达侧 `openImported`/`probe` 只读本地判重（`bid-import.ts:317-375,450-454`）与 `openAgentSession`（只切界面）。`importTender` 新导入才需要 `GET /v1/tenders/:id`（`bid-import.ts:355-375`）。
- **归档**：归档详情 200，导入标书入口仍可用；已有项目不受影响。
- **软删/404/403 降级**：雷达详情 404 降级页按 `source.snapshot` 字段逐项展示：`来源：{snapshot.title || 项目名 || '招标雷达（本机项目）'} · 采购人 {snapshot.buyer || '未记录'} · 截止 {snapshot.deadline ? 本地时间格式 : '未记录'} · 导入于 {formatImportedAt(importedAt)}`；按钮 `打开标书项目（本机）`；缺失字段写 `未记录`/不渲染该段，不编造。**反例 fixture**：snapshot 缺 `title`/`buyer`/`deadline`、全 null、旧项目无 snapshot、`deadline=null`、非法类型 → 均中性降级且不崩。
- **验收否定式**：把 `/v1/tenders*` 全部 stub 成记录器/失败，打开已导入项目 → tender 请求数 === 0；点击 `已导入标书 · 打开` → tender 请求数 === 0；已归档/已删除 tender 不影响打开。

### 8.4 旧 `local` 项目认领流程与界面（owner 拍板新增，APP 内）

**可见性（N4）**：仅当前账号 `confirmed` 且已登录时，在标书写作项目列表顶部显示独立入口/区 `本机未归属项目（{N}）`（**仅来自 `source?.kind === 'tender-radar'` 且 `effectiveAccountId === 'local'` 的雷达导入项目**；不混入当前账号项目集合、不计入当前账号判重/导出；**无 `source` 的手动/历史项目不在此列表、仍正常显示在当前账号项目列表且可打开/编辑**）；未登录 `local` 模式下项目列表就是本机项目列表，无需认领入口。身份 `unconfirmed` 时不列任何账号/未归属项目并显示「正在确认账号…」。

**列表行字段**：项目名 `name`、采购人 `client ?? '未记录'`、截止 `deadline ?? '未记录'`、导入时间 `formatImportedAt(importedAt)`、来源商机 `targetTenderId`（短 id 或快照标题）、勾选框（批量）；操作：`认领到当前账号`（单项）、顶部 `认领所选（{k}）`（批量，未选时 disabled）。

**认领确认模态（`ConfirmModal`，非原生弹窗）**：

- 标题 `认领本机项目到当前账号`；
- 正文 `将把以下 {N} 个项目归到你当前账号 {email}：{每行：项目名 · 导入时间}。认领后其他账号不可见；只写 project.json 的 source.accountId，不改项目内容。`
- 冲突预检（打开模态前主进程批量查当前账号项目 `targetTenderId`）：若存在冲突，模态内独立警示区：
  - 标题 `当前账号已有同一条商机的项目`；
  - 每行 `{本机项目名} · 同一商机已有项目：{已有项目名}` + 按钮 `打开已有项目`；
  - 冲突项不参与认领；底部按钮改为 `只认领无冲突项（{k 个}）`（无冲突项时 disabled/不显示）与 `取消`；**绝不自动新建/覆盖已有项目**。
- 无冲突时主按钮 `确认认领`；提示行 `取消不会写入任何文件。`；`busy` 期间按钮 disabled + gate（`project.claim`）。
- 取消 / Esc / 点遮罩：关闭模态，**不写任何文件、不改内存缓存、不写 `account-migration.json`**。

**原子写入规则（主进程 `sparkii:projectClaim` / local action）**：

1. 认领前再校验：文件仍存在、解析成功、**`source?.kind === 'tender-radar'`**、`targetTenderId` 非空、`effectiveAccountId(source) === 'local'`（若已是其他账号/其他值/无 source 手动项目 → 不满足认领资格，不覆盖；直接调用返回冲突/失败）；再次查当前账号无同 `targetTenderId`（并发 double-claim：若已有则冲突失败，不新建/覆盖）。
2. 构造新内容（**N7**）：保留 `project.json` 除 `source.accountId` 外所有字段语义（**解析后 JSON 仅 `source.accountId` 变化；`updatedAt`/`progress` 等值不变**）；不要求成功路径字节级序列化逐字相同；仅写 `source.accountId = currentAccountKey`（不写 `snapshot`/归档态/顶层字段，不改 `updatedAt`/不重算 `progress`）。
3. **专用 fenced 原子写（§8.1 唯一写路径的明确例外，N7）**：复用/扩展 `workspaceWrite` 的 temp+rename 语义并保留既有 Admission/审计（不调用 `writeProject`，因为 `writeProject` 会重算 `progress` 并更新 `updatedAt`）；在同一工作区写临时文件 `project.json.claim-<uuid>.tmp` → fsync/close → rename 原子替换 `project.json`；任一步失败：删除临时文件、保留原 `project.json` 字节不变（文件级回滚），返回错误 `CLAIM_FAILED`/`CLAIM_CONFLICT`，UI 常驻错误卡 + 可重试/取消；**不写半成品**。
4. 成功（N7）：主进程清理 `chat-session-titles` 的 `clearCache` 并广播 `project-changed`/返回 IPC 成功；**渲染层在收到 IPC 成功/广播后调用 `forgetCachedProject`**（该函数依赖 renderer `localStorage`，主进程不可直接调用）+ 清除账号作用域项目列表缓存、刷新项目列表/未归属计数/`bidImportLookup` 缓存；**已成功项不回滚**；批量逐项原子执行，返回 `{succeeded:[{projectId,name}], conflicts:[...], failed:[{projectId,code}]}`，UI 汇总 `已认领 {n} 项；冲突 {m} 项；失败 {k} 项`（冲突/失败项项目字节保持原样，可重试）。
5. 认领后：该项目出现在当前账号项目列表；`bidImportLookup/Batch` 对 `targetTenderId` 命中它（判重命中，不再重复导入）；打开已有项目仍零 radar 网络；其他账号仍看不到。

**验收断言（owner 点名）**：

- 账号 B 不可见账号 A 的雷达导入项目（项目列表/lookup/batch/缓存均不命中；反例 fixture：A/B 同 targetTenderId 不同项目名）；**无 source 手动/历史项目不被账号过滤隐藏：已登录账号列表可见并可打开，未归属列表不包含它（N4 反例）**。
- 旧 `local` **雷达导入**项目登录后出现在「本机未归属项目」；逐项/批量认领成功后 `source.accountId`=当前账号、解析 JSON 仅该字段变化（`updatedAt`/`progress` 不变），未认领前当前账号列表/判重/导出不可见；无 source 手动项目仍正常可见可打开（N4）。
- 取消/Esc/点遮罩：零写入（`project.json` 字节不变、mtime 不变、缓存不变）。
- 冲突：当前账号已有同 `targetTenderId` 项目 → 模态展示冲突提示、不写冲突项、不自动新建/覆盖；`只认领无冲突项` 仅写无冲突项；已有项目仍正常打开。
- 失败（写盘/权限/解析失败）：项目原字节不变（或临时文件清理）、返回失败、可重试；批量中成功项保持已认领、失败项仍为 local。
- 认领后判重命中：`bidImportLookupBatch`/`bidImportLookup` 返回当前账号该项目；再次从雷达导入同 `targetTenderId` 走已存在打开（不新建）；新导入写 `accountId`=当前账号，登出写 `local`。
- 不跨账号可见/不共享导出：项目列表/导出入口不出现其他账号的雷达导入项目；无跨账号分享 IPC/路由。
- **认领前后文件/缓存（N7）**：**按解析后字段语义断言**——认领后 `project.json` 解析结果仅 `source.accountId` 变化，`updatedAt`/`progress` 等字段值不变（不要求成功路径字节级序列化/空白逐字相同）；写盘失败/临时文件失败时原文件字节不变。主进程不调用 `writeProject`，专用 fenced temp+rename + Admission/审计生效；成功后渲染层 `forgetCachedProject` 被调用、项目列表/lookup 缓存失效并返回新归属；主进程只做 `clearCache` + 广播，不直接访问 renderer localStorage。
- 身份 `unconfirmed`：不列未归属项目、项目导入/认领均拒绝 `IDENTITY_UNCONFIRMED`，零文件写入。

## 9. UI/UX 流程与状态机

### 9.1 状态机

**同步/列表状态：**

```text
[legacy 旧服务端] --手动刷新探测成功--> [首次全量]
[无 token] --delta(since 空) 多页--> hasMore=false 写 token --> [已同步]
[已同步] --delta--> 200 合并（hasMore 分页；token 只在 false 写）--> [已同步]
[已同步] --delta--> 304（可选）--> [已同步] 保持 token
[已同步] --网络失败/5xx--> [离线/陈旧，保留缓存] --退避/手动--> [已同步]
[任意] --400 SYNC_TOKEN_INVALID--> [重建中：清缓存+token，旧内存快照只读] --首次全量成功--> [已同步]
[任意] --403 权限收回--> [无权：清缓存+token，仅本机商机] --手动重试/权限恢复--> [首次全量]
[任意/后台] --账号切换/登出--> [清渲染态+停旧 epoch+清账号缓存] --> [新账号/未登录 local]
```

**详情状态：** `loading`（首次进详情/缓存命中可直出，再后台条件刷新；仅 `detail_revision==revision` 才发 If-None-Match）→ `ready-active` / `ready-archived(readonly)` / `removed-deleted` / `removed-excluded` / `removed-unknown` / `no-permission(403，进 §3.5 整片权限收回)` / `offline-stale(缓存只读)` / `error(5xx/解析失败)`。**身份/能力状态：** `account_unconfirmed`（有票无 userId：正在确认账号、禁止写/缓存）/ `capability_unknown`（`/v1/me` 未回：不判 legacy、不发 delta）/ `legacy`（无 capabilities）/ `confirmed`（lifecycle）。状态由数据推导，不靠布尔记忆（证据规则 §3）。

**写状态（每 `WriteGate` key）：** `idle → submitting（按钮 disabled + gate 占位）→ success（回填缓存/关闭模态/清草稿/toast）| failure（常驻错误/DecisionCard；保留输入/草稿；release gate）`；`REVISION_CONFLICT` → `conflict-card`（`current` 合并、最多刷新详情一次、不自动重发）→ 用户 `刷新最新`/`取消`；`TENDER_ARCHIVED` → `archived-readonly` + 常驻卡；`TENDER_DELETED` → `removed-deleted` 页。

**批注状态：** `本地批注(local) → 导入中（分批）→ imported | skipped(reason)`；团队批注 `canEdit` 由服务端字段；草稿 `saved` 状态独立于发布。

### 9.2 反馈渠道与可读性规范（唯一渠道：`shared/feedback`）

依据 `DESIGN.md:100-135` 与 `apps/desktop/shared/feedback/index.tsx:1-36`（四渠道，不造第五个）：

| 用途 | 渠道 | 规则（本设计） |
|---|---|---|
| 进行中（同步中/重建中/导入中/提交中） | `StatusSlot` 固定槽位（`:86-131`） | 始终占位、容器高度恒定；一行 + 省略；可带一个次级动作（如 `重试`/`详情`）；不插流 |
| 瞬时结果（已删除批注/已导入一条/已恢复草稿） | `NoticeToast`（`:173-244`） | 3–6s 自动消失，可展开详情；可带一个动作（如 `打开标书项目`）；同句只出现一个渠道 |
| 需要决策/确认/冲突/归档/删除/失败 | `DecisionCard`（`:134-157`）或 `ConfirmModal`（`radar-forms.tsx:87-89`） | 不自动消失、常驻直到用户点明确按钮；失败必须带 `关闭`；模态满足 `DESIGN.md:123-135`（可见遮罩/标题×/Esc/点遮罩/焦点返回） |
| 要读的明细（导入结果 skipped 明细、错误诊断） | `PayloadDialog`（`:267+`） | 主界面只留摘要 + `详情`；明细弹窗可复制；裸 JSON 不进 UI（`looksLikePayload` 在 `feedback/index.tsx:39-54`） |

- **可读性**：只用 `--fb-*`/`--bw-*` 令牌（`apps/desktop/shared/feedback/feedback.css:11-35`，如 `--fb-text`/`--fb-risk`/`--fb-surface`），不在 P1 新组件里硬编码浅色值；浅色/深色两种主题下错误文本与背景对比度均按现有反馈组件令牌验证（实现验收：两主题截图/对比度检查，错误提示不因主题变白底白字/黑底黑字）。
- **常驻手动关闭**：所有错误/冲突卡必须常驻到用户点 `关闭`/`取消`/主动作；不使用 `RadarToast` 自动消失显示错误（现有 `RadarToast` `radar-toast.tsx:6-28` 仅保留给瞬时要闻；P1 新增错误/反馈用 `shared/feedback`，同一页面不要两套 toast 并存——现有 `index.tsx:1565` 的 `RadarToast` 若替换，需同步测试）。
- **无原生弹窗**：不调用 `alert/confirm/showMessageBox`（主进程历史已移除，`external-service-registration.ts:335-342`；当前 `rg` 桌面雷达/主进程无 alert/showMessageBox，只有文件选择框 `ipc.ts:4192+` 与业务无关）。
- **离线/失败保留**：错误不顶掉正文（固定槽/浮层），不隐藏本地缓存/草稿。

### 9.3 关键界面字段级草案（文字与按钮具体）

#### A. 列表页（`RadarList`，现有结构 `radar-list.tsx:106-188`）

- 标题行：`招标雷达`；右侧按钮 `刷新`（同步中 disabled，文案 `同步中…`）、`手动添加商机`。
- 状态行（ticker 现有 `index.tsx:1448` 可扩展）：状态点 + 文案：
  - `同步中…`
  - `已同步 · 最后同步 {MM-DD HH:mm}`
  - `离线 · 显示 {MM-DD HH:mm} 的本地缓存` / `离线 · 仅显示本机商机`
  - `正在重建本地缓存…`
  - `同步失败 · {原因} · 上次同步 {MM-DD HH:mm}`（+ 状态条 `重试`/`详情`）
  - `当前账号无权查看团队商机`
- 顶部固定状态条（`StatusSlot`/错误条，不挤布局）：
  - 离线：`当前离线，显示 {MM-DD HH:mm} 的本地缓存`（无缓存：`当前离线，仅显示本机商机`）
  - 错误：`同步失败：{原因}` + `重试` + `详情` + `关闭`
  - 恢复：toast `已恢复同步 · 更新 {k} 条`
- 范围分段（现有）：`全部` / `团队` / `我的`（默认缓存视图不发送 `scope` 查询，`我的`=本地手动商机；搜索态映射见下方搜索与筛选）。
- 生命周期分段（新增，位于范围旁）：`活跃` / `已归档` / `全部（含归档）`（tooltip：`全部（含归档）= 活跃 + 已归档；平台排除或已删除的商机不会出现在这里。`）。默认 `活跃`；切到 `已归档` 标题下说明 `归档商机仍可查看详情、原文、附件与时间线。`；切到 `全部（含归档）` 说明 `包含活跃与已归档；不含平台排除或已删除。`
- 搜索与筛选（按契约 v1.1 §3.1#1 + 表 3.1-A + §2.8 修正）：
  - 搜索框 placeholder `搜索商机标题`（`q` 映射服务端 `q` = **title contains only**，不是采购人；采购人用独立 `buyer` 输入；输入 300ms 去抖后进入服务端搜索；清空回到本地缓存列表）。
  - 筛选抽屉（现有 `radar-list.tsx:142-168`）在默认缓存视图保留现有筛选；新增字段：`采购人` 输入（映射 `buyer`）、`截止日期从`/`截止日期到`（`date`，映射 `deadlineFrom/deadlineTo` 为 `YYYY-MM-DD`；**发送字符串由服务端按服务器时区解释为当日 00:00**；半开 `[from,to)`：`deadlineFrom` 为所选日期当日 00:00 含边界，`deadlineTo` 为所选日期**次日 00:00 不含边界**（契约 §2.8）；客户端不做本地时区转换/不假设 UTC `Z`；时间展示按 RFC3339 本地偏移解析时间戳，不做字符串比较）。
  - 服务端搜索态：当任一服务端参数非默认值（`q`、`buyer`、`deadlineFrom`、`deadlineTo`、`category`、`region`、`status`、`hasDetail`、`archiveState` 非缺省/显式 active）→ 进入服务端搜索模式：
    - **游标算法表（contract v1.1 表 3.1-A 冻结；cursor opaque 不解析）**：
      | 请求特征 | 服务端游标 | 客户端行为 |
      |---|---|---|
      | 仅旧参数（limit/cursor/sort/includeReject/scope=mine/q/category/region/status/minScore/deadlineBefore/deadlineAfter/hasDetail），含仅 `q`、含**显式 `archiveState=active`** | legacy offset 游标 `o:N` | 透传 cursor，不解析 |
      | 出现 `archiveState=archived`/`archiveState=all`，或任一 `buyer`/`deadlineFrom`/`deadlineTo` | keyset opaque 游标 | 透传 cursor，不解析；换参数清 cursor，不混两套 |
    - 发送的服务端参数：`q`（title）、`category`、`region`、`status`（仅团队状态映射；本地 `viewed/ignored` 不发服务端）、`hasDetail`、`buyer`、`deadlineFrom`、`deadlineTo`、`archiveState`（当前生命周期）、`limit=50`、`cursor`；**不发送桌面独有的 `band`/`urgent`**（搜索态禁用并在抽屉显示 `匹配度/仅紧急请在清除搜索后使用`）；`scope` 按下行规则。
    - **本地 scope / 本地手动商机（R-12/R-17）**：搜索态只显示平台商机；**本地手动商机（`kind:'private'`）不参与搜索、不出现在结果中**，列表顶部固定说明 `搜索显示平台商机；本机手动商机请清除搜索后查看`。范围分段：`全部`/`团队` 不发 `scope`（服务端默认无 scope 过滤，返回所有团队可见商机）；`我的` 在搜索态**发送 `scope=mine`**（服务端语义=当前账号已认领的团队商机，**不是**本机手动商机，与本地「我的」同名不同义）；切回本地缓存视图时 `我的` 仍为本地手动商机。
    - 清空所有搜索字段后回到默认缓存列表；搜索态不写 syncToken、不入云缓存；搜索分页 `加载更多` 独立 cursor。
    - 搜索态 KPI：只显示 `已加载 {items.length} 条`（不显示全量 `共 N 条`，平台搜索分页未给 total 时不得编造总数，遵守证据规则）。
    - 搜索空态：`没有匹配“{q}”的商机` + 说明 `可清除搜索或调整采购人/截止日期。` + `清除搜索`。
  - 本地列表底栏（默认视图）：`共 {N} 条`（缓存内过滤后计数；N 为本地过滤数，不是平台总数——若当前是缓存部分（同步未完成）显示 `已加载 {N} 条 · 同步中`；不沿用现状 `serverTotal` 误导）。
- 归档行字段：
  - 标题 + `已归档` 徽标 + 现有 `已导入标书 · 打开`（若已导入）。
  - meta：`{buyer 或 '采购人待补充'} · {region} · 归档于 {YYYY-MM-DD} · {原因}`；原因：`截止已过（自动归档）` / `管理员归档` / `平台未说明归档原因`。
  - 不显示「立即跟进/认领」类操作；点击整行打开详情。
- 批注计数（owner 裁定 10 / v1.1 §2.1）：**列表不显示批注计数/chip/`批注 0`/未加载计数**（服务端不返回该字段）；详情/批注 tab 仅在打开后按 `GET /annotations` 已加载结果展示（完整拉取显示 `团队批注（n 条）`，截断/未完整显示 `团队批注（已加载 n 条）`；§6.2）。
- 移除提示条（若存在未确认 tombstone）：`有 {N} 条商机已删除或不可见` + `查看` + `关闭`。
- 空态：
  - 活跃无商机：`还没有商机` / `团队商机会随同步自动出现在这里；也可以先手动录入一条本机商机。`（沿用现有文案 `radar-list.tsx:169-173`）按钮 `手动添加商机` / `刷新`。
  - 已归档无商机：`还没有归档商机` / `商机截止 7 天后会自动归到这里，仍可查看详情和附件。` 按钮 `查看活跃商机`（切回活跃）。
  - 搜索无结果如上。
  - 无权：`当前账号无权查看团队商机` / `你的本机商机仍可使用；如需访问团队商机，请联系管理员或切换有权限的账号。` 按钮 `重新检查`；`手动添加商机` 保持可用。
- 加载态：列表 loading `正在加载商机…`（现有）；后台刷新不盖列表（顶部 ticker 显示同步中）；搜索 loading `正在搜索…`。

#### B. 详情页（`RadarDetail`）

- 头部（现有 `radar-detail.tsx:654-668`）：标题 + 隐私徽标；新增归档徽标 `已归档`（tokens 中性/警示色，不用红色错误色）。
- 归档固定横幅（`ready-archived`）：
  - `已归档 · {YYYY-MM-DD HH:mm} · {原因}`（原因同列表）
  - `仍可查看详情、原文、附件与时间线；可回填中标结果、追加批注、提交反馈和导出；不能认领、推进状态或生成新详评。`
- 「下一步」动作按钮（现有 `radar-detail.tsx:672-694`）：
  - 归档结果回填提示（桌面实现选择，非契约强制要求；contract 允许确认前自行提示）：**未认领归档行（`claimedBy` 为空 + 归档态）在确认前固定展示提示 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`；已认领归档行不显示该通用提示；判断不依赖当前用户 id/角色**；普通成员提交返回 403 时按 §5.3 常驻卡展示同文案，请求计数 1、不重试（不自动重发、不提供重试动作）。
  - 归档：认领按钮 `已归档 · 不能认领`（disabled；`aria-disabled=true`；点击无请求）；若归档前已认领：`已归档 · 不能取消认领` disabled；生成详评 `已归档 · 不能生成新详评` disabled（title `归档商机不能生成新详评`）；`导出简报` 保持可用；`已中标/未中标` 选择见 §5.6；`导入到标书写作` 槽位保持可用（已导入显示 `已导入标书 · 打开`）。
  - 头部 / 下一步下方的操作说明行：`归档商机仅支持结果回填、批注、反馈、导出与只读查看。`
- 详情错误/状态：
  - 403（`FORBIDDEN`/`ACCESS_DISABLED` 统一）：进入 §3.5 整片权限收回分支（清该账号缓存/附件索引字节、重置 token、置 forbidden；**不清登录令牌，仅 401 清**）；页面 `无权查看这条商机` + `当前账号没有雷达读权限，或权限已被收回。` 按钮 `返回列表`、`重新检查`（手动重试走无 token 首次全量）；写 403 不触发该分支。
  - 已删除/excluded/unknown：见 §4.4 面板；按钮 `返回列表`、`打开标书项目（本机）`。无 `重试`。
  - 404 但本地有缓存/已导入：在「内容已下线」面板下显示来源快照行（§8.3）。
  - 离线：`离线 · 正在显示 {MM-DD HH:mm} 的缓存内容；可查看但不能提交写操作。` 常驻状态条（不放 toast）；写按钮在离线时禁用并说明 `当前离线，联网后才能提交`。
- 批注 tab：见 §6.2/6.3；发布确认、编辑、删除、导入结果文案已列。
- 附件 tab：提示语按 §7.4；归档时追加 `已归档 · 附件只读`；历史本机副本区标题 `本机已下载副本` + 每行 `平台已替换/清空 · 本机副本`；按钮 `预览`/`在本机打开`/`下载`（沿用 `AttachmentRow`）。
- 时间线/变更与行动：按 §4.3 渲染新事件；无数据空态 `还没有变更记录`；加载失败常驻行 `时间线读取失败：{原因}` + `重试`（保留已知内容/不冒充空）。
- 相似案例/历史 L3：允许读取；失败态区分 `平台未开放`/`读取失败`（现有 `casesLoad` `radar-detail.tsx:413-421,775` 已有分态）。

#### C. 冲突 / 失败决策卡（`DecisionCard`，常驻不自动消失）

- 冲突卡（`REVISION_CONFLICT`）：
  - 计数说明：错误后自动补全详情 ≤1 次；用户点击 `刷新最新` 是新的用户发起请求，另计 1 次详情 GET，不占自动预算（§5.3）。
  - 标题：`这条商机已被其他人更新`
  - 摘要：`最新版本 r{current.revision} · 状态 {状态中文} · 认领：{claimedBy 空→「未认领」；否则本地已有 ownerName 优先；无则「已认领（其他成员）」，不渲染 userId 为显示名} · 更新于 {MM-DD HH:mm}`
  - 正文：`你的操作没有提交，输入和草稿已保留。请刷新最新内容后重新确认。`
  - 按钮：`刷新最新`（主动作）、`取消`
- 归档拒绝卡（`TENDER_ARCHIVED`）：
  - 标题：`这条商机已归档`
  - 正文：`归档后仅支持结果回填、追加批注、提交反馈与导出；{动作中文}没有提交。`
  - 按钮：`知道了`、`返回列表`
- 删除/下线卡（`TENDER_DELETED`/旧 404）：
  - 标题：`内容已下线`
  - 正文：`这条商机已从平台删除，无法继续操作。已导入的标书项目仍可在本机打开。`
  - 按钮：`返回列表`、`打开标书项目（本机）`（有导入时）
- 权限卡（403 写，不清缓存）：
  - 标题：`没有权限执行这次操作`
  - 正文按动作：`当前账号无权修改这条批注。` / `只有认领人或管理员可以更新这条商机。` / **归档结果回填未认领行：`只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`** / `当前账号没有操作团队商机的权限，请联系管理员或切换账号。`
  - 按钮：`关闭`
- 前置条件卡（428，可带 current）：标题 `需要先刷新这条商机再操作`；正文 `这次操作没有提交。请刷新最新内容后重新确认。`；若带 `error.current` 显示与 409 相同摘要行并按 `applyConflictCurrent` 合并（同 409）；按钮 `刷新最新`（**用户新发起**，拉取不带 If-None-Match 的 200 详情，另计 1 次 GET，不占自动刷新 ≤1）/`取消`；错误后自动补全详情 ≤1 次。
- 幂等冲突卡：标题 `请求标识冲突`；正文 `本次操作没有提交，请重新发起。`；按钮 `关闭`。
- 通用失败条（网络/5xx）：`提交失败：{describeFailure 文案}`；按钮 `重试`、`关闭`、`详情`（PayloadDialog 显示 requestId/诊断 id，不带 token/正文）。

#### D. 空态 / 加载 / 离线总则

- 三种“没有”分开（证据规则）：`缺失`（老服务端没字段）不显示 0/空结论；`空`（平台明确无批注/无附件）显示空态；`未加载`（还没请求/离线）不显示已检查结论。例如批注列表未加载时不写 `0 条批注`；附件未加载不写 `没有附件`，先显示加载态/离线提示。
- 写操作在离线/403/归档禁用时：按钮视觉 disabled + gate 不发请求 + 给出原因文案（不是静默不可点）。

---

## 10. 实施拆包（P1 分步）与验收断言

### 10.1 分步实施与每步验收

> 以下是**未来实现**拆包，本任务不改代码；每步可独立 PR/测试。

| 步骤 | 范围 | 交付 | 验收（含否定式） |
|---|---|---|---|
| **P1-0 契约类型与传输链** | 扩展 `Tender`（`revision/contentVersion/attachmentsVersion/archiveState/...`；不含列表批注计数）/`TenderListQuery`/新错误 code/`current`（精确键集按 §4，不含显示名字段）；导入响应 `importedItems`+`tenderRevisions` 类型；主进程错误信封透传；`If-Match`/`Idempotency-Key` 1..128 header 透传；`exactKeys` 放行 `note`；`WriteGate` 基础（仅请求函数占位）；`normalizeTimelineItem` 新 kind+旧 id 保留（新 id 连字符命名空间）；`normalizeTenderDelta`/annotation 类型；`/v1/me` capabilities 四布尔类型；版本字段助手（`tenderVersion` 取 `contentVersion`、附件键 `attachmentsVersion` 优先回退 `v<version>`） | 不改 UI 也能通过契约单测 | ① 旧响应无新字段照常渲染、不报错、附件键回退 `v<version>`；② 旧写请求 body 键集合与旧白名单一致，不含 `revision/ifMatch`；③ 返回 409/428 `error.current` 能到 `TenderRadarError.current`（固定键集按 §4，无显示名字段）；④ 同一写入口同拍触发 N=5 次 → 请求计数 1（gate 只包请求函数）；⑤ 409/428 后该 action 请求计数仍 1（无自动重放）；⑥ 分析请求 `tenderVersion` 取 `contentVersion`/`version`，不等于 `revision`；⑦ `Idempotency-Key` 1..128 校验（超长拒绝）；旧接口忽略 key；⑧ `GET /v1/me` capabilities 四布尔解析，缺失判 legacy；对象存在但个别位为 false 时按位禁用对应路径 |
| **P1-1 主进程缓存/同步/账号桶** | `radar-lifecycle.db` 表（含 `detail_revision`、`generation/rebuilding`）、`RadarLifecycleService`/协调器、delta 分页与 token 规则、removed 处置（未知名忽略/清 tombstone）、详情 `detail_revision` 完整性、账号身份 `resolveAccount()` + `platform.userId` 持久化、`/v1/me` capabilities 探测、`personal.*` 路由/合并视图/`annotationDrafts`、清理与登出 | 缓存/同步服务 + 本地 action/IPC + 事件广播；测试用临时 dataDir | ① 多页 delta 第 2 页失败 → `sync_token` 未变，重试后从旧 token 合并幂等；② `hasMore=true` 的 `syncToken` 永不落盘，只有 false 落盘；③ `SYNC_TOKEN_INVALID` → 一次首次全量，不循环；本地 `overlays/annotationDrafts/project.json` 字节不变；④ 读 GET 403（`FORBIDDEN`/`ACCESS_DISABLED`，含批注 `/annotations`）→ 清该账号 `radar_tender`/`radar_annotation_cache`/`radar_tender_removed`/附件索引字节、重置 `sync_token`、状态 `forbidden`；**不清登录令牌（仅 401 清）**；写 403 不清缓存；⑤ 切换账号不返回上一账号缓存；账号桶文件不含 `shared`/`privacy`，旧 OS 桶 `shared` 是唯一 shared、合并视图只读可读且留在旧桶；**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**，旧 shared 不复制进账号桶、无复制/认领到账号桶流程、隐私开关不重置；⑥ 旧服务端（`/v1/me` 无 capabilities）不发 delta/`If-Match`、不写 sync state；⑦ 仅 delta/列表缓存行打开详情不得 304；409/428 刷新必须 200 不是 304；⑧ 首次全量失败/重启后 `rebuilding=1` 不展示 partial 幽灵行，重试新 generation 清场；⑨ 身份 unconfirmed 不写任何桶/缓存，离线重启有票读同一账号缓存，bootstrap 失败不落 local；**A 登录后新登录 B + bootstrap 失败 → unconfirmed 不读 A；B 成功后切 B 并清 A 云缓存**；同步重试按 §3.7 预算（协调器独占，≤3/重建≤2）；⑩ `annotationDrafts` save→load→仍在；发布成功删除 |
| **P1-2 读路径与归档 UI** | 列表缓存视图/生命周期分段/归档行；详情只读态与按钮矩阵（未认领归档回填：桌面实现选择，非契约强制要求：确认前固定提示 + 403 后专属文案、不重试）；removed 计数条与已移除视图；错误组件接入 `shared/feedback`；重试/离线状态；**列表不显示/不编造批注计数；详情/批注 tab 按 GET annotations 已加载结果计数**；服务端搜索 offset/keyset 精确表（显式 archiveState=active→offset；archived/all/buyer/deadline*→keyset）、`scope=mine` 与本地手动商机分离、日期半开；时间线软删批注 `payload.deleted` | 列表/详情 UI 改造 | ① 归档商机本地认领/生成分析按钮 disabled → 请求数 0；② 归档商机仍能打开附件/时间线/历史 L3；③ 归档商机 `won/lost` 回填：owner/管理员成功；**未认领归档行确认前固定提示（桌面实现选择，非契约强制要求；已认领行不显示），普通成员提交 403 展示专属文案且请求计数 1、不重试**；④ `removed` 后列表不静默消失、详情显示已下线且无网络错误文案；未知 id removed 无 tombstone/计数不变；⑤ 同步失败保留团队缓存行（不回退到只有 manual）；⑥ 搜索不发 syncToken、不写缓存；仅旧参数/仅 q/显式 archiveState=active 用 offset，archived/all/buyer/deadline* 用 keyset（不混 cursor）；搜索态本地手动商机不显示、`我的` 发 `scope=mine`；日期半开 [from,to)；⑦ 旧服务端响应仍能渲染列表/详情；⑧ **列表无批注计数/`批注 0` chip；批注数仅在打开详情/批注 tab 后按 GET annotations 已加载结果展示，截断显示「已加载」**；⑨ 详情 403 后缓存清空 |
| **P1-3 写路径冲突/回填** | If-Match 捕获与格式、写成功 revision/归档字段回填（非完整详情清 `detail_revision`）、`applyConflictCurrent` 共享 helper、**428（可带 current）/409 冲突/归档/删除/幂等冲突处理（按 v1.1 校验顺序）**、`WriteGate` 获取点（请求函数入口+模态预生成 key）、`status` note 与归档结果回填、**`claimedBy` 显示名 fallback（不显示短 userId）**、按钮写用捕获 expectedRevision（主进程不替换）/工具写方案 A（`radar_tender.revision` 列注入+唯一 key+冲突 helper；`lifecycle=false` 不带 If-Match 不先 GET 详情；capability_unknown 不写）、写前预检 404 放行（BLOCK 8） | 写操作 UI 与错误卡 | ① 连点 N 次各写入口 → 每次请求数 1；取消重开旧 key 未发、新 key 1 次；失败重试同 body 复用 key、改 body/重新确认新 key；② 409 `REVISION_CONFLICT` 不自动发第二次写、`current` 摘要（本地 ownerName 优先，否则「已认领（其他成员）」，不渲染 userId）、草稿保留、`刷新最新` 拉 200 无 If-None-Match 并写 `detail_revision`；③ 428：带 current 同 409 合并/刷新，无 current 仅刷新，均不自动重发写；④ 409 `TENDER_ARCHIVED` 切只读、不重试；⑤ 409 `TENDER_DELETED`/旧 404 已下线且不重试；⑥ 写成功缓存 revision 更新且 `detail_revision=NULL`；旧响应无 revision 不崩；⑦ `status.note` ≤4000 通过主进程白名单且值到达传输层、>4000 本地阻断；⑧ 工具写按 N2 二分（legacy/lifecycle=false 不带 If-Match 且 lifecycle=false 不先 GET；仅 lifecycle=true 缓存无行先 GET 详情取 revision；capability_unknown 不发起）并注入唯一 key，409/带 current 428 调用 helper 并至多自动刷新 1 次无 If-None-Match 详情，结果带 `error.current`；⑨ 写前预检遇 404 不替代服务端 428/409（主进程 IPC 已删行写测试）；⑩ 批注 PATCH/DELETE 的 If-Match 取打开编辑器/删除确认模态捕获的 expectedRevision（缓存前进仍发旧值→409，主进程不替换/不本地伪造）；⑪ 409/428 自动刷新 ≤1 与用户点「刷新最新」分别计数 |
| **P1-4 团队批注** | annotations GET(limit=100, MAX_PAGES=10；默认契约 limit=50)/POST/PATCH/DELETE/import 客户端与缓存；批注 tab 两区；草稿（`annotationDrafts` 归一化/校验/隐私拦截）；权限 `canEdit`；批量导入 `importedItems`+`tenderRevisions` 多 tender 消费；**不做列表批注计数/不本地维护计数**（仅详情/批注 tab 按已加载结果展示）；父 revision 联动；pagination 截断不标完整；MEDIUMTEXT/20k 码点+80k UTF-8 字节 | 批注功能 + 测试 | ① 导入同一批本机批注两次 → 服务端/请求幂等，`duplicate` 不改本地正文、不自动重试；② 连点 `导入到团队`/发布 N 次 → 请求 1；③ 非 `canEdit` 不显示编辑/删除且直接调 API 403 常驻提示；④ 导入结果 `imported/skipped` 分开展示，`importedItems` 逐条按 `sourceLocalId→{id,tenderId}` 写 `platformNoteId`（不比较内容）、`tenderRevisions` 逐 tender 写各自 revision（顶层 revision 仅提示）、skipped 文案按枚举且本地保留；⑤ 父 revision 变化触发一次批注刷新且不覆盖草稿；⑥ 缓存重建后草稿仍在；草稿 save→重新 load→仍在→发布成功删除，非法/含联系人草稿拒绝且旧值不变；⑦ 旧服务端隐藏团队批注入口不报错；⑧ 20k emoji（80k 字节内）通过、超 80k 字节/1000 条上限/截断不标完整；⑨ body trim 后计数（含空白边界与空串）；迁移复制模态后独立导入确认按钮 `导入到团队`；createdAt RFC3339 校验（Z 合法、空/非法本地 invalid 不发送） |
| **P1-5 附件 v2** | 账号级根路径 `radar-cache/accounts/<accountKey>/attachments/...`（相对键字面一致）；回退 `v<version>`；索引表；活跃/归档配额与清理；旧无账号路径首次归属/迁移/登出清理；supersede/归档本机副本；解析完成 bump 重下载不擅自同键复用；文案修正 | 附件缓存服务 + UI 提示 | ① `attachmentsVersion` 缺失 → key 用 `v<version>`；存在（含 0）→ 用 `v<attachmentsVersion>`；② 版本 bump（含解析完成）→ 新键 miss 重取，不复用旧键；③ 归档商机清空后本机已下载副本仍可打开，未下载显示平台未提供而非网络错；④ `deleted/excluded` 清该商机缓存；⑤ 超配额先驱逐活跃旧版本，活跃清完/超归档配额才按 LRU 清归档，**最终总字节 ≤ `ATTACHMENT_TOTAL_MAX_BYTES` 且文件数 ≤ 上限**；⑥ 登出清该账号附件字节及无归属旧路径；⑦ 旧无账号路径首次命中归属当前账号并删除旧键、legacy 不跨账号复用；⑧ 文案 `PlatformSection.tsx:304/308`、`radar-detail.tsx:741` 已与事实一致；⑨ 旧键不再作为当前命中键，旧副本按配额保留/清理不强制删除 |
| **P1-6 标书项目归属（owner 已定）** | `ProjectSource.accountId/snapshot`（B9 `{title,buyer?,deadline?,contentVersion?,fetchedAt}`）类型 + 双归一化 + 主进程写入 `accountId`；lookup/batch/项目列表按账号过滤；项目列表缓存账号键；404/403 snapshot 降级；**旧 local 项目认领（APP 内入口、逐项/批量、冲突预检、临时文件+rename 原子写、失败保留 local、取消不写、成功后判重命中）**；先过 §8.2 检查项 | 项目归属/认领 + 测试 | ① 新导入项目写 `accountId`=当前账号，登出写 `local`；旧项目读为 `local` 且文件字节不变；② 归一化 round-trip 保留 `accountId/snapshot`（含缺失/非法）；③ 账号 B 看不到/不判重账号 A 的项目，也不共享导出；④ 打开已有项目（含已删除/已归档商机）→ `/v1/tenders*` 请求数 0；⑤ 项目列表缓存不泄漏上一账号行；⑥ 无 snapshot/字段缺失旧项目中性降级不编造标题；⑦ 旧 local 雷达导入项目认领：取消零写入、冲突不写/不覆盖/不新建、失败原字节不变、成功仅改 `source.accountId`（updatedAt/progress 不变）、认领后 `bidImportLookup/Batch` 命中、逐项/批量结果汇总；⑧ 身份 unconfirmed 导入/认领拒绝且零写入；⑨ 无 source 手动/历史项目始终可见可打开、不列入未归属；⑩ 认领专用 fenced 原子写例外（不经 writeProject）+ 渲染层 forgetCachedProject |
| **P1-7 收尾/文案/回归** | 统一 `shared/feedback` 在雷达 P1 新增面；移除 P1 相关旧私有 toast/流内错误（或加关闭+固定布局）；旧 0.1.7 兼容回归；文档测试 | 回归套件 + 验收报告 | ① 旧客户端否定式（契约 §8.4 1–7）逐条通过；② 浅色/深色错误可读且常驻手动关闭；③ 不出现系统原生弹窗；④ 工作区仅 docs/代码按后续 PR 范围；无 token/密钥字样 |

### 10.2 验收断言清单（可执行、含否定式）

**兼容与回退**

1. 旧响应缺 `revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason/syncToken`（以及 P1 不存在的列表批注计数/显示名字段）→ 列表/详情照常渲染，不报错、不显示 `0` 假值、不清缓存、不创建 `radar_sync_state`（断言：sync 表行数 0、附件键含 `v<version>`；无这些键也不期待它们）。
2. 旧写 `POST /v1/tenders/:id/status` body 只有 `status`（或旧客户端请求）→ 主进程放行/平台处理成功；新客户端 `status` 带 `note` 可过主进程白名单，**且 note 值逐字到达传输层请求 body**（断言：传输层捕获 JSON 键集合 `['status','note']` 且 note 值与输入一致），body 无 `revision/ifMatch` 字段。
3. 新客户端在旧服务端（`GET /v1/me` 无 `capabilities`）→ legacy：所有写请求 header 不含 `If-Match`；请求序列**不含 `/v1/tenders/delta`**（即使旧服务端对 `/delta` 返回 JSON 404 也不得触发删除/空列表/首次全量失败）；list query 不含 `archiveState/buyer/deadlineFrom/deadlineTo`；不出现归档分段（或禁用+中性说明）；附件键 `v<version>`；空列表不会被误判为 legacy（能力只看 `/v1/me`，不看列表是否为空）；账号隔离规则不变（账号桶不含 `shared`/`privacy`，旧 OS 桶 `shared` 唯一，见 §2.3）。**对象存在但个别布尔为 false（fixture：lifecycle=false/delta=false/annotations=false/writeIdempotency=false 分别）→ 仅该能力对应路径禁用/回退，其余能力不误禁，不得整包当 legacy**。
4. 对旧服务端收到 409/404（无 `current`）→ 只显示一条旧语义提示、不自动重发、不因缺 `current` 崩溃；旧接口忽略 `Idempotency-Key`，恢复不依赖 key 去重。
5. `attachmentsVersion` 为 `0` 时使用 `v0`；只有 `undefined/null` 回退 `v<version>`（反例 fixture 把 0 与缺失分别摆上）。
6. `normalizeTimelineItem` 对新增 kind（`annotation/feedback/analysis/export/attachment/archived/restored/released` 及可选 `shared`）不丢弃；对未知 kind 保留降级条目而非整条消失（反例 fixture：未知 kind）；**旧四类 id 保持 `version-/claim-/job-/followup-` 原字符串，新事件 id 不被解析/重写**；`payload.deleted=true` 的 annotation 事件展示 `已删除` 且无编辑/删除入口。

7. 多页 delta：第 2 页失败/被取消 → `radar_sync_state.sync_token` 严格等于旧值（不推进）；旧数据未清；重试成功后按 revision 幂等合并无重复行。
8. 首次全量/增量最后一页 `hasMore=false` → 同一事务写 `sync_token=响应.syncToken`（首次全量产出 `full:false`，多页 `nextCursor` 保持 `full:true`、全程 `removed=[]`）；`hasMore=true` 时任何页都不写 token（断言：拦截 DB 写，token 仅在 false 时变化）；**首次全量（`full:true`/首次直到首个 false）即使响应异常出现 removed 也忽略不清本地行（防御）**。
9. `SYNC_TOKEN_INVALID`：收到 400 后请求序列不含拿旧 token 的第二次 delta（不循环）；首次全量请求 `since` 缺省/空（`full:true`）；本地 `overlays`/`annotationDrafts`/`project.json` 字节不变；重建期间旧内存快照可见；**清空 `radar_tender`/`radar_annotation_cache`/`radar_tender_removed` 与 `radar_attachment_cache` 索引 + `sync_token`；附件字节保留（按 `attachmentsVersion` 键仍可命中/由配额清理）**。
10. 读 GET 403（`FORBIDDEN`/`ACCESS_DISABLED` 统一）：任一 `/v1` 读路径（delta/详情/时间线/文档/附件/批注 GET `/annotations` 等）返回 403 → 清该账号 `radar_tender`/`radar_annotation_cache`/`radar_tender_removed` 计数为 0、附件索引/字节计数为 0、`sync_token` 为空、状态 `forbidden`；恢复权限后下一请求不带旧 token（无 since 首次全量）；**不清登录令牌/登录票（仅 401 `AUTHENTICATION_REQUIRED`/`PLATFORM_SESSION_EXPIRED` 清票并引导重登）**；**写 403（含写批注、含 `ACCESS_DISABLED` 写）→ 动作级错误卡、保留输入、不清缓存/不改 token（对照断言）**；**批注读 403 与批注写 403 必须分别命中上述两支（N1 对照）**。
11. 离线/5xx：同步失败后列表 `items` 仍含缓存团队行（断言请求后 `items` 中团队行数不变，修复现状 `index.tsx:506` 只留 manual）；状态为离线而非空白/网络假报。
12. 刷新在飞窗口内连点 N 次（N=2/5）：主进程单飞，**实际 delta 请求序列严格为 1 次**（不是 N-1、不是 N、不含额外重试）；完成后下一次手动刷新才发新 1 次。
13. `ETag` 304：**仅 `detail_revision == revision`** 的完整详情缓存第二次可命中 304 → 不发新业务请求、不清缓存、不改 token、不改草稿；**仅由 delta/列表缓存的行（`detail_revision=NULL`）或写回填/409-428 current 合并后打开详情不得带 If-None-Match、不得 304，必须 200 并写 `detail_revision`**；409/428 冲突后补全详情请求不带 If-None-Match 且必须 200；切 cursor/筛选/账号后不带旧 `If-None-Match`；不同账号不共享 304 缓存（反例 fixture：两个 user 同 query）。
14. `removed`：**所有 reason 先判未知名 — id 不在本地缓存/tombstone 的 removed 幂等忽略：不写 tombstone、`removedCount` 不变、不清附件/批注、不报错**；已存在 id 才写/更新 tombstone、列表/详情可见且不冒充网络错；`archived/unarchived` 在 active/archived 窗口按方向移动且不清附件；`band_reject` 隐藏但不算删除；**后续该行作为 items 恢复（非 reject）→ tombstone 被删除、`removedCount` 减 1、`hidden=0/hidden_reason=NULL`**。
15. 账号切换/登出/身份：① 切换后列表 0 行来自旧账号（反例 fixture：两账号都有同 id 不同 title 的 tender，断言显示新账号 title）；② **账号切换/登出本身不改动旧条目、不写旧桶；旧桶既有 `manual/overlays/privacy/shared` 记录不因切换/登出改变（**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；仅 §2.3 路由写 action 触发）；账号桶永不含 `shared`/`privacy`，合并视图只读呈现旧桶 `shared`；`privacyRevision/epoch` 文件未被重置**；③ **离线重启有票（有持久化 userId）读同一账号缓存**；bootstrap 失败/degraded 不写 local 桶、不切账号；恢复后仍读同一账号缓存；④ **有票但无任何 userId（unconfirmed）→ 不读写任何账号桶/云缓存、项目导入/工具写/批注写拒绝**，列表显示正在确认账号。

**写路径**

16. 连点否定式（每个写入口）：同拍 N 次触发（含 modal 确认双击、`select onChange` 连点确认、批注发布双击）→ 底层 transport 该 action 请求计数 1；`Idempotency-Key` header 唯一 1 个；成功后再次点击 → 请求计数 +1（新 key）；**模态打开不占 gate（取消后可立即发起另一写）；同一模态双击 confirm 走同一预生成 key；取消/重开旧 key 从未出现在请求且新开用新 key；失败后点重试（同 body）复用失败尝试同一 key，改 body/重新确认用新 key；写请求无自动重试（传输层计数 1）；按钮写与工具写共用同一 header 注入且一次尝试只出现一个 `Idempotency-Key`**。
17. 冲突否定式：409 `REVISION_CONFLICT` 带 `current` → 主进程调用共享 `applyConflictCurrent`（按钮写与工具写均走）：只渲染 1 个冲突提示节点；该写 action 请求计数保持 1（无自动重放）；`current` 最新摘要字段按 contract §4 固定键集（显示名 fallback 本地已知 ownerName/「已认领（其他成员）」，不显示短 userId）；**`detail_revision` 被清空**；**按钮/界面写用打开确认模态/编辑器时捕获的 `expectedRevision`（背景 delta/详情刷新不更新它；无捕获才回退缓存/先读详情），主进程只校验格式并注入 header、不得用最新缓存值替换；工具写用缓存 `radar_tender.revision` 列**；草稿/输入未被覆盖；**错误后自动补全详情 `autoRefreshDetailCount ≤1`，不带 `If-None-Match`、响应必须 200 后写 `detail_revision`**；用户点 `刷新最新` 是新的用户发起请求（`userRefreshClickCount=1` 另发 1 次 GET，不占自动 ≤1 预算），之后需用户再次确认才发新写请求（新 key）。**428：带 `current` 同 409 合并/清 detail_revision/自动刷新 ≤1；无 current 也自动刷新 ≤1（均不带 If-None-Match 且 200 写回）；均不自动重发写；请求计数保持 1**。
18. 409 `TENDER_ARCHIVED`：本地只读态切换 + 常驻卡；该写请求计数 1；无第二次请求；被禁入口后续点击请求计数 0。
19. 归档商机允许项：owner/管理员 `status={won/lost, note}` 成功（模拟 200）并更新 followUp/revision；**桌面实现选择，非契约强制要求：未认领归档行（`claimedBy` 为空 + 归档态）确认前固定展示提示 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（contract 允许确认前自行提示，非强制；判断不依赖当前用户 id/角色），已认领归档行不显示该通用提示；普通成员提交 → 403 展示同文案、请求计数 1、不重试（不自动重发、不提供重试动作）、不自动刷新冲突**；`feedback`/`export`/批注写/附件读成功；`analyses` 请求在本地被禁不发；即使绕过本地直接调，若返回 409 `TENDER_ARCHIVED` 按归档卡处理、若返回 `REVISION_CONFLICT` 按冲突卡处理（两码均防御处理，不自动重试，不依赖服务端返回顺序）。
20. `TENDER_DELETED`/旧 404：tombstone 保存；附件索引/字节清除；详情已下线页；无 `重试` 按钮；已导入项目打开仍成功（tender 请求 0）。
21. `If-Match` 格式：发出严格 `W/"<revision>"`（含引号、弱前缀）；body 无 revision；缺 `revision`（legacy）不发；428 到达时不自动重发：带 current 同 409 合并，无 current 触发不带 If-None-Match 的一次 200 详情刷新，均需用户重新确认；**写前 `validateTarget` 遇 404 对带 If-Match/新接口不得直接 fail（须放行服务端按契约 v1.1 §3.0-7 优先级返回 428/409 TENDER_DELETED/409 TENDER_ARCHIVED/409 REVISION_CONFLICT/404）；无 If-Match 旧接口保留旧 404**（通过主进程 IPC 对已删行写测试）。
22. 写成功回填：响应含最新 `revision/contentVersion/attachmentsVersion/archiveState/archivedAt/archiveReason` → 缓存/详情/列表同步更新（`contentVersion` 只来自响应字段；`archiveOverride` 若出现只留 raw/忽略不展示），后续写用新 revision；**除非响应为完整详情，写回填后 `detail_revision=NULL`**；响应无这些字段（legacy）不崩、保持旧流程。
23. 幂等重试（B4 修正）：**新接口（批注新增/编辑/软删）**网络超时后用户点重试（同 body）复用同一 `Idempotency-Key`（长度 1..128），改 body 或重新确认生成新 key；409 `IDEMPOTENCY_CONFLICT` 不自动重试；**旧接口（claim/release/status/feedback/export/share）服务端忽略 key，客户端不自动重试，网络超时后提示先刷新确认再重试**；`analyses` 保持既有 24h 幂等。
24. `status.note` >4000：本地按 trim 后 Unicode 码点校验先挡（请求数 0），显示原因；服务端 400 兜底；**合法 note 值到达传输层（§10.2 #2）**；`status.note` textarea 不设 4000 UTF-16 原生长度截断（fixture：输入 4000 码点 emoji 不被截断、4001 码点提交阻断）；归档商机选择 `new/following/paused` 本地不发请求。

**批注**

25. 团队批注 `canEdit=false` 不渲染编辑/删除；直接调用返回 403 → 常驻错误、不重试、刷新列表。
26. 批量导入：同一 `sourceLocalId` 重复提交 → 服务端 `duplicate`（`existingId`）不新增行；本地第二次导入不发包含已 `imported` 的条目；skipped 条目 `syncState='skipped'` 且本地内容保留；不会把 skipped 文案显示为成功；**多 tender `tenderRevisions` 逐 tender 写各自 revision（单值 revision 不写多行）；`importedItems` 含/可反查 `tenderId` 计数**。
27. 导入结果文案覆盖 5 个枚举（`duplicate/tender_not_visible/tender_deleted/tender_excluded/invalid`）各 1 条 fixture；未知 reason 走中性兜底且保留本地。
28. 批注草稿（BLOCK 15）：**`radar.annotation.draft.save` 保存 → 重新 `personal.load` → 草稿仍在（trim 后文本/annotationId/baseRevision/updatedAt 一致）→ 发布成功调用 draft.delete → 重新 load 不再有草稿**；非法字段（tenderId 不合法 / trim 后空串保存语义 / trim 后 body>20000 码点或>80000 UTF-8 字节 / baseRevision 负数 / updatedAt 非法 / 超 1000 条）不落盘且旧值不变；含联系人正文被 `CONTACT_DATA_DENIED` 拒且旧草稿不变；账号切换按桶隔离、其他账号不可见；缓存重建/发布失败/离线保留。
29. 父 revision 联动：delta 更新父行 revision → 打开/正在看批注 tab 时仅刷新批注一次（请求数 1），不覆盖草稿；再次 revision 变化才再拉；不循环；**`GET annotations?limit=100` 分页最多 10 页=1000；若 10 页后 hasMore 仍 true/中途截断，`tender_revision` 置 NULL（不标完整），UI 显示已加载部分**。
30. 批注写/删/导入成功后父行 revision 更新（import 按 `tenderRevisions` 逐 tender；顶层 revision 不写父行）；列表不显示批注计数、不编造未加载计数（仅打开详情/批注 tab 后按 `GET /annotations` 已加载结果计数）；批注列表分页游标不写入 syncToken。
31. 附件缓存键（BLOCK 14）：**`radar-cache/accounts/<accountKey>/attachments/<tenderId>/v<attachmentsVersion>/<attId>.<ext>`（账号根后相对键 = 契约字面键）**；缺字段回退 `v<version>`；版本 bump 后新 key miss、旧 key 命中不再复用（反例 fixture：相同字节但 version 不同，断言请求了网络取新版本）。
32. 归档 + supersede：平台详情 `attachments=[]` 且 GET 旧附件 404 → 本地已下载副本仍可打开/保存（网络请求 0）；未下载显示 `平台未提供该附件（已清空或已替换）` 而非网络错误。
33. 清理（BLOCK 9）：构造超过活跃配额/文件数的缓存 → 先删活跃非当前/被 supersede 项，再删活跃最旧；活跃清完仍超总上限或超归档配额才按 LRU 清归档（先非当前/已 supersede）；`deleted/excluded` 清该商机项；登出清该账号项；**清理后断言 `Σ size_bytes ≤ ATTACHMENT_TOTAL_MAX_BYTES` 且文件数 ≤ `ATTACHMENT_CACHE_MAX_FILES`、活跃 ≤ `ATTACHMENT_CACHE_MAX_BYTES`、归档 ≤ `ATTACHMENT_ARCHIVE_MAX_BYTES`（归档不再“永不驱逐”）**。
34. 旧无账号路径（BLOCK 14）：`radar-cache/attachments/<tenderId>/...` 首次命中仅在 confirmed 账号下归属/迁移到账号根并删除旧键；身份 unconfirmed 不读取；legacy 不跨账号复用；登出/切换清残留无归属旧路径；归档旧路径同样迁移不留在共享路径。

**项目归属 / 反馈 / 验收风格**

35. 项目归属（owner 已定）：`source.accountId` 写入/保留 round-trip（仅 `source?.kind === 'tender-radar'`；无 source 手动/历史项目不参与账号过滤/认领，已登录列表可见可打开且不在未归属列表）；旧项目无字段读为 `local` 且读时不重写；新导入写当前确认账号（无票写 `local`，unconfirmed 拒绝零写入）；账号 B 看不到/不判重/不导出账号 A 的雷达项目；打开已有项目（归档/删除/离线）`/v1/tenders*` 请求数 0；项目列表缓存按账号 key 隔离不泄漏；**旧 local 雷达项目认领：取消/Esc 零文件写入，冲突展示不写冲突项/不覆盖/不新建，写盘失败原字节不变；成功按解析后字段语义断言仅 `source.accountId` 变化（`updatedAt`/`progress` 等值不变；不要求成功路径字节级序列化逐字相同），认领后 `bidImportLookup/Batch` 命中、未归属计数减、当前账号列表出现、其他账号仍不可见；批量逐项原子汇总**。
36. 反馈：错误提示浅色/深色可读（按 `--fb-*` 令牌渲染，检查对比度）；常驻错误必须手动 `关闭` 才消失；瞬时成功 ≤6s 消失；同一句不跨两个渠道出现；无 `alert/confirm/dialog.showMessageBox` 调用。
37. 证据风格：每个新增界面结论都有「没有 X 时不许出现 Y」反例 fixture（例如无 `canEdit` 不许出现编辑按钮、无 `syncToken` 不许出现已同步缓存状态、无 `attachmentsVersion` 不许用新键、无 `current` 不许显示冲突摘要数值）。
38. **列表批注计数/显示名字段已撤回（owner 裁定 10 / contract v1.1 §2.1/§4）**：列表/delta/详情响应不含 `annotationCount`；桌面不显示列表 chip/不显示 `批注 0`/不编造未加载计数；仅在打开详情/批注 tab 后按 `GET /annotations` 已加载结果展示；`error.current` 固定键集不含 `claimedByName`，fallback 按 §4；测试断言响应不存在这些键也不渲染对应文案。
39. **显示名 fallback（owner 裁定 10 / contract v1.1 §4/§9.17）**：`error.current` 固定键集按 contract §4（不返回显示名字段）；`claimedBy` 空→「未认领」；非空优先本地已知 `ownerName`，否则「已认领（其他成员）」，**不显示短 userId/不得把 userId 当显示名渲染**；反例 fixture：有本地 ownerName/无 ownerName/claimedBy 空 三态；428/409 同 fallback。
40. `importedItems`（contract v1.1 §3.2#23 / B8）：本批成功项按 `sourceLocalId→id`（含/反查 `tenderId`）精确写 `platformNoteId`；测试中即使存在正文相同但 id 不同的批注也正确映射（反例：映射只读 `sourceLocalId`/`id`，不比较正文/作者/时间）；未在 `importedItems`/`skipped` 的项防御性保持 local，不谎报 imported；`imported == importedItems.length`；整批重放不重复映射。
41. 工具写通道方案 A（§5.7/contract §9.11；N2 二分 + B4 lifecycle=false）：工具发起写时（按钮写与工具写共用同一 header 注入且一次尝试一个 `Idempotency-Key`；工具通道不读/不替换按钮通道的 expectedRevision），① **legacy**（`capabilities` 字段缺失，旧服务端/无 revision）→ 不带 `If-Match`（旧行为）；② **`capabilities` 对象存在但 `lifecycle === false`** → 视为旧/禁用并发，**不带 `If-Match` 且不要求先 GET 详情**（写请求 1 次直达，不产生前置详情 GET）；③ **`capabilities.lifecycle === true`** 且缓存有 revision → 主进程注入 `If-Match: W/"<radar_tender.revision 列>"` 与唯一 `Idempotency-Key`（同一尝试不出现第二个 key，模型入参无须传）；④ lifecycle=true 且缓存无该 tender/无 revision → 先 `GET /v1/tenders/:id`（不带 If-None-Match，200 写 `detail_revision`）取 revision 再发带 If-Match 的唯一写请求（写请求数 1，前置详情 1）；⑤ **capability_unknown（`/v1/me` 未返回/网络失败/尚未探测）** → 不发起工具写（写请求数 0）或等待能力确认，**不得静默降级为 legacy**；cache revision 落后时收到 409 → 调用 `applyConflictCurrent` 更新缓存行 + `detail_revision=NULL` + 广播 1 次、请求数保持 1、不自动重放；至多 1 次无 If-None-Match 详情 200 刷新；**428：带 current 同 409 合并/刷新，无 current 至多 1 次刷新，请求数 1**；工具结果含 `error.current`；写成功回填后下一次工具写用新 revision。
42. 版本字段：分析请求 body `tenderVersion` 严格等于响应 `contentVersion`（缺失时 `version`），且 `tenderVersion != revision` 断言；附件键只取 `attachmentsVersion`（缺字段回退 `v<version>`）；`revision` 只出现在 If-Match/ETag/同步/冲突语义中。
43. `source.snapshot` 与 `archiveOverride`：snapshot 按 contract v1.1 §9.15 冻结 `{title:string; buyer?:string; deadline?:string; contentVersion?:number; fetchedAt:number}`（fetchedAt epoch ms；deadline RFC3339 带偏移/空值归一；title 原值；round-trip 保留）；旧项目缺 snapshot/字段缺失中性降级不编造（fixture：全缺失、全 null、非法类型）；source 不存动态归档状态；`archiveOverride` 写回包/详情若 additive 出现保留 raw/忽略，不向普通用户界面渲染。
44. **首次全量 generation（BLOCK 6）**：首次全量开始前事务持久化 `generation=newGen, rebuilding=1` 并清场（含清掉旧 committed/partial/幽灵行，不保留旧 generation 云端缓存）；第 2 页失败/进程重启后 `rebuilding=1` 或 token 空时，读接口不返回 partial 为完整缓存，重启重试使用 `newGen+1` 并再次清场；成功后 `rebuilding=0`、token=响应 syncToken；不再有结束时 `DELETE ... generation < newGen` 冗余步骤（开始时已清空）。
45. **详情完整性（BLOCK 1）**：列表/delta upsert 后 `detail_revision=NULL`，打开详情发无 If-None-Match 请求得 200 并写 `detail_revision=revision`；随后相同 revision 可 304；写成功回填（非完整详情）、409/428/`applyConflictCurrent` 后 `detail_revision` 再次为 NULL；缓存 payload 不完整（如缺 attachments/versions）时不得带 If-None-Match。
46. **搜索契约（R-12/表 3.1-A/§2.8）**：仅旧参数（含仅 `q`、**含显式 `archiveState=active`**）走 legacy offset `o:N`；出现 `archiveState=archived/all` 或 `buyer`/`deadlineFrom`/`deadlineTo` 走 keyset cursor；两者 cursor 不混用；`category/region/status/hasDetail` 作为保留旧参数发送，`band/urgent` 搜索态禁用；**日期以 `YYYY-MM-DD` 字符串发送，由服务端按服务器时区解释为当日 00:00，半开 `[from,to)`（deadlineFrom 当日 00:00 含，deadlineTo 次日 00:00 不含）；客户端不做本地时区换算、不假设 UTC**；搜索态本地手动商机不显示、`我的` 发送 `scope=mine`（与本地手动商机分开）、清除搜索后回本地视图；搜索/筛选不写 syncToken、不回写云缓存。
47. **重试计数口径（N6 冻结）**：① 同步 GET（delta/首次全量）由协调器独占重试，传输层对该类请求 `maxRetries=0`，每次失败 1 次 HTTP；协调器自动重试增量 ≤3 次（30s/2min/10min，总 HTTP ≤4）、重建 ≤2 次（30s/2min，总 HTTP ≤3）；② 非同步 GET（详情/时间线/附件/搜索）无协调器退避，传输层单层最多 1+2 次 HTTP；③ 写请求（含带 key/旧接口）自动重试 0 次（每次尝试 1 HTTP）；④ 渲染层 client `maxRetries=0` 不叠加；⑤ 用户发起次数与协调器自动重试次数/底层 HTTP 次数分开计数；连点 N 次 = 用户发起 1 次、写 HTTP 1 次。
48. **身份/桶路由（BLOCK 2/3 + contract §9.1（M-1））**：有票无 userId → `unconfirmed` 拒绝所有写（含草稿/导入/工具写）且不创建任何桶/缓存；离线重启有票用持久化 userId 读同账号缓存（userId 绑定须与票/会话代际匹配）；bootstrap 失败不落 local 桶；**旧 OS 桶 `shared` 是唯一 shared（迁移/账号切换本身不改动旧条目（不自动迁移、不整体删除、不重写既有 `shared` 记录）；允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）；新建/写入仍落旧桶）；账号桶 schema 不含 `shared`/`privacy`（即使旧文件有也忽略）；不存在将旧 shared 复制/认领进账号桶的流程**；切换后旧 `shared` 合并视图只读可读；账号 A 的 manual/overlays/annotationDrafts 不出现在 B（B 仅见旧桶 shared 只读）；`privacyRevision/privacyState` 不被重置；`personal.archive` 失败可幂等重试不丢数据；登录 A 后新登录 B 必须先清 A userId 绑定（N3，见 #53）。
49. **写前预检（BLOCK 8）**：通过主进程 IPC 对已软删行发起带 If-Match 的旧接口写与新批注写 → 不返回预检 `TARGET_UNKNOWN`/旧 404，按契约优先级得到 409 `TENDER_DELETED`（或缺失 If-Match 的新接口 428）；无 If-Match 旧接口仍旧 404 行为；归档行旧接口带 If-Match 得到 409 `TENDER_ARCHIVED`；**归档行旧接口不带 If-Match 也返回 409 `TENDER_ARCHIVED`**（按 contract §7.2/§8.2(b)/§8.3 #10，不得落成旧 404/CONFLICT；0.1.7 通用冲突文案且不重试）。
50. **批注多字节/上限/分页（B7 + trim 修正 + UI 级）**：`body` **先 trim() 再计**；trim 后 20000 个 emoji/多字节字符（≤80000 UTF-8 字节）本地校验通过并送服务端（平台 MEDIUMTEXT，C20）；**UI 级用例：通过 composer 输入/粘贴 20k emoji（UTF-16 长度 40000）不被 HTML 原生长度截断（已移除 20000 字符 HTML 原生长度限制；或上限足够宽松），计数器按码点显示 `20000/20000`，发布前校验通过并发送服务端**；trim 后 20001 字符或 >80000 字节/1000 条上限/trim 后空串本地阻断+服务端 400；包含首尾空白的边界 fixture（20001 含空白 trim 后 20000 通过、trim 后空串拒绝）；annotations 分页 100×10 截断时 `tender_revision=NULL` 且显示「已加载」不称完整。
51. **legacy 能力探测（B12/v1.1 §9.12 + B4）**：`/v1/me` 无 capabilities 字段（旧服务端，含列表为空）→ legacy，不请求 `/delta`；`/v1/me` 返回 `capabilities:{lifecycle:true,delta:true,annotations:true,writeIdempotency:true}` → 按位启用四路径；**对象存在但个别位为 false 时按位禁用（`lifecycle=false` 禁归档并视为旧/禁用并发：工具写不带 If-Match 且不要求先 GET 详情；delta=false 不调用 /delta，annotations=false 隐藏团队批注，writeIdempotency=false 禁用强制 key 的新批注写），不把整包误判 legacy**；旧服务端 `/v1/tenders/delta` 返回 JSON 404 stub 下不误删本地行、不显示「已删除」、不进入错误循环；`/v1/me` 网络失败（capability_unknown）时显示能力确认中、不误判 legacy、不发起工具写。
52. **导出（B10）**：`POST /v1/analyses/:id/export` 响应 `exportId` 为 string（真实台账 id），桌面只当 opaque 透传/展示，不用它构造下载 URL 或校验；下载只打开响应 `url`（ticket `eid` 由平台校验）；归档商机仍可导出；历史仅审计的导出不出现在时间线（`export` 事件仅来自 `radar_export`）。
53. **身份代际绑定（N3）**：① A 登录后（持久化 `platform.userId=A`）再新登录 B 且登录响应无 `user.id` → 新票落盘前清除 A 的 userId 绑定；bootstrap 失败/未完成 → `unconfirmed`，不得读 A 的账号桶/云缓存/附件索引（读请求/桶访问计数 0）；② bootstrap 返回 B → 绑定并切到 B，同时清 A 云缓存/`sync_state`/附件索引字节；③ 登录响应直接带 `user.id=B` → 原子写新票+B 绑定，不残留 A；④ `handleAuthFailure`/登出/换票路径清除旧绑定；`resolveAccount()` 第 2 级在绑定不匹配时返回 `unconfirmed` 而非 confirmed A。
54. **PATCH/DELETE 批注 If-Match 来源（N5）**：打开编辑器/删除确认模态时捕获父 `expectedRevision`；即使随后缓存 `radar_tender.revision` 前进，PATCH/DELETE 仍发送旧 `expectedRevision`（header 逐字 `W/"<旧>"`）→ 服务端返回 409 `REVISION_CONFLICT` 并按冲突卡处理（不自动重试）；主进程不得用最新缓存值替换/校验 If-Match；缓存中找不到父 tender 时仍放行请求（non-blocking 复核），不得本地伪造 404/409/428；缺失 If-Match header 时原样发往服务端按契约返回 428；无捕获时才回退当前缓存 `radar_tender.revision`，无缓存先读一次详情。
55. **项目认领专用写/缓存（N7）**：**按解析后字段语义断言**——认领前后解析 `project.json` 仅 `source.accountId` 变化，`updatedAt`/`progress` 等字段值完全不变（不要求成功路径字节级序列化/空白逐字相同；写失败/临时文件失败时原文件字节不变）；主进程不调用 `writeProject`，走专用 fenced temp+rename + Admission/审计（临时文件失败清理、原文件字节不变）；成功后主进程清 `chat-session-titles` `clearCache` 并广播；渲染层在 IPC 成功/广播后调用 `forgetCachedProject`，项目列表/账号作用域缓存与 `bidImportLookup` 失效并返回新归属。
56. **无 source 手动/历史项目可见性（N4）**：已登录账号项目列表仍显示并可打开无 `source` 的手动/历史项目（不按账号过滤隐藏）；「本机未归属项目」列表不包含它、直接调用认领返回资格失败/冲突且零写入；`bidImportLookup/Batch` 不误命中/不隐藏它。
57. **导入批注 createdAt 校验与迁移流程（非阻塞）**：`createdAt` 缺失/空串/非法 → 本地预检按 `invalid` 跳过不发送（保留本地内容）；`Z` 与 `±HH:MM` 偏移均合法可发送；迁移模态 `归属到当前账号` 仅复制本地数据不发导入请求，随后独立导入确认模态点 `导入到团队` 才发 `POST /v1/annotations/import`，取消/仅保留本机不发。
58. **未认领归档回填提示与 403 不重试（M-2 / contract §4、§7.2、§9.16）**：**桌面实现选择，非契约强制要求**：桌面保留固定确认前提示作为实现选择（contract 允许自行提示、非强制）：仅当行 `claimedBy` 为空且 `archiveState='archived'` 时，在 `won/lost` 确认前固定显示 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`，不依赖当前用户 id/角色；已认领归档行不显示该通用提示；普通成员提交后服务端返回 403 时展示同文案常驻卡，**请求计数 1、不重试（不自动重发、不提供重试动作）**，不自动刷新冲突。

---

## 11. v1.1 对齐记录、修正清单与仍存缺口

### 11.1 六项契约最终核对（`contract-v1.md` v1.1 已定死；按版本+节号引用）

1. **`/v1/me` capabilities**：`contract-v1.md` v1.1 §3.0-8 + §3.1 #0：`GET /v1/me` 新增 additive `capabilities:{lifecycle,delta,annotations,writeIdempotency}`（四布尔，恒出现）；旧服务端 200 无此字段 → 桌面 legacy；**禁止**用 `/v1/tenders/delta` 404 判定（旧服务端返回 JSON 404 `NOT_FOUND`）。设计已改死：§0.2 表 #1、§1.3、§3.2、§3.7、§4.1、§5.5、§10.2 #3/#51；已按 v1.1 写死并加入四布尔逐位门控。
2. **`source.snapshot`**：§9.15 冻结：`snapshot?: {title: string; buyer?: string; deadline?: string; contentVersion?: number; fetchedAt: number}`；`fetchedAt` epoch ms；`deadline` RFC3339 带偏移（空值省略或 null 由桌面归一化统一）；`buyer` 原始 purchaser；`title` 原值不截断；`contentVersion` 不用 `tenderVersion`；平台不解析/校验；`normalizeSource`/`sourceTag` round-trip；旧项目不重写；`source` 不存动态归档状态。设计已改死：§2.6、§8.1、§8.3、§10.2 #43。
3. **`importedItems` + `tenderRevisions`**：§3.2 #23 + §9.3：`{imported, importedItems:[{sourceLocalId,tenderId,id}], skipped:[{sourceLocalId,tenderId?,reason,existingId?}], tenderRevisions:[{tenderId,revision}], revision}`；`importedItems` 按请求顺序且 `imported==len`；`tenderRevisions` 逐受影响 tender 最新 revision；顶层 `revision` 仅提示（多 tender 取最大），**不得用于父行回填**。设计已改死：§5.1、§6.1、§6.4、§10.2 #26/#40，删除了「单值 revision 兜底」分支。
4. **428 是否带 current**：§3.0-7 + §4：**428 允许带 `error.current`（与 409 同形状，可定位时应带；§9.7 若带按 409 合并）**；校验顺序冻结：①鉴权/权限/可见性（401/403；有读权但不可见 404）→ ②新接口幂等重放 → ③If-Match 428/格式 400 → ④删除/归档检查（软删 409 `TENDER_DELETED`；归档 409 `TENDER_ARCHIVED`）→ ⑤If-Match revision 不等 409 `REVISION_CONFLICT` → ⑥业务校验。设计已改死：§4.2、§5.3、§5.5、§5.7、§9.3 C、§10.2 #17/#21/#39/#41；PlatformOwner R1 统一 analyses 同用 ④ 归档检查先于 ⑤ `REVISION_CONFLICT`（§5.5/§11.4）。
5. **时间偏移 / `deadlineTo` 边界**：§2.8 + §3.1 #1 + 表 3.1-A：全部时间以服务器本地偏移 RFC3339（+08:00）存取/输出，不转 UTC；`YYYY-MM-DD` 统一半开 `[from,to)`，`to`/`deadlineTo` 表示次日 00:00:00 不含；RFC3339 按瞬时 `>=from`/`<to`；旧 `deadlineBefore/After` 保持 RFC3339 `<=`/`>=`。设计已改死：§9.3 A 搜索日期/游标表（`YYYY-MM-DD` 由服务端按服务器时区解释）、§4.3/§9 时间展示说明；无 UTC 假设。
6. **`SYNC_TOKEN_INVALID` 是否清附件字节**：§4 + §6.4 + §9.2：**只清云端元数据缓存**（`radar_tender`/`radar_annotation_cache`/`radar_tender_removed`/`radar_attachment_cache` 索引）+ `syncToken`；**附件字节不强制删**（按版本键可保留/重新命中，走配额清理）；读 403（FORBIDDEN/ACCESS_DISABLED 统一）清元数据+索引字节+重置 token 但不清理登录令牌（仅 401 清），§6.3 明确平台不把旧 token 判无效，客户端自行清 token 后无 since 首次全量（contract §6.2/§6.3/§9.2 最终冻结）。设计已改死：§3.5、§3.7、§10.2 #9/#10。

### 11.2 与 contract-v1 v1.1 的修正/冲突清单（旧口径 → v1.1 最终；设计已改）

| 项 | 旧口径/早期设计 | v1.1 最终口径 | 设计处理 |
|---|---|---|---|
| 列表批注计数（旧 v1 addendum，已 superseded） | 旧 addendum 拟增列表/delta 批注计数，桌面本地乐观计数/显示 chip | **撤回（owner 裁定 10）：P1 不做列表批注计数；桌面不得编造未加载计数；仅打开详情/批注 tab 后由 `GET /annotations` 已加载结果展示** | §6.2 重写、§9.3 A、§10.1 P1-2/P1-4、§10.2 #30；删除本地计数算法/列表 chip/`annotation-normalize` 字段 |
| `error.current` 显示名字段（旧 v1 addendum，已 superseded） | 旧 addendum 拟在 `error.current` 返回显示名，冲突卡优先显示 | **撤回（owner 裁定 10）：`error.current` 固定键集按 §4（不返回显示名字段）；`claimedBy` 空=未认领，非空用本地已知 ownerName 或「已认领（其他成员）」，不显示短 userId** | §4.2、§5.3、§5.7、§9.3 C、§10.2 #17/#39；删除 current 显示名字段与解析 |
| `source.snapshot` | 早期 `tenderVersion`/全部可选/null | §9.15 精确 `{title:string; buyer?:string; deadline?:string; contentVersion?:number; fetchedAt:number}`；epoch ms；deadline RFC3339 偏移；旧项目不重写；source 不存归档状态 | §2.6、§8.1/#43 更新；已按 v1.1 写死 |
| `shared` 桶（M-1 限定） | 桌面早期按 BLOCK 3 讨论过账号桶 shared；旧稿把旧桶既有记录描述为整体不可变，与旧桶 `shared` 写入/删除路由矛盾 | contract @1f6e4d6fd（PR #76 已合并）§8.4#7/§9.1/§9.2 最终口径：**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；账号桶 schema 永不含 `shared`/`privacy`；合并视图只读呈现旧桶 `shared` | §2.3/§2.4 路由表/存储布局/验收已同步 @1f6e4d6fd 措辞（含 `认领`；不复制进账号桶、无旧 shared 复制/认领到账号桶流程）；`contact.delete` 两边扫；`review-resolution.md` 190 行新增「M-1 限定」行 |
| `import` 回包 | 早期 `{imported,skipped,revision}` 或 `importedItems` 无 `tenderId`；单值 revision 兜底 | §3.2#23：`importedItems:[{sourceLocalId,tenderId,id}]` + `tenderRevisions:[{tenderId,revision}]` + 顶层 `revision` 仅提示 | §5.1/§6.1/§6.4/#40 改死；删除单值兜底 |
| 旧接口 `Idempotency-Key` | 早期所有写带 key 可幂等 | B4：旧 `/v1` 写与控制台旧写忽略 key（analyses 24h 例外）；只有新接口持久幂等 | §5.1/§5.4/§5.5/#4/#23 已更新 |
| 428 / 校验优先级 | 早期「428 不合并 current」与 428→400→404/TENDER_DELETED→REVISION→ARCHIVED | 428 可带 current；顺序权限/可见性→幂等重放→428/400→删除/归档→REVISION→业务；**PlatformOwner R1 统一 analyses 为 ④ 归档检查先于 ⑤ `REVISION_CONFLICT`（contract §3.1#9 已落文）** | §0.2 表/§4.2/§5.3/§5.5/§10.2 改死；桌面保留双码防御，以归档先于 revision 为最终顺序；无「内部矛盾待澄清」表述 |
| 时间/时区 | 早期「UTC RFC3339/UTC 边界」 | B5/§2.8：服务器本地偏移 RFC3339；`YYYY-MM-DD` 半开 `[from,to)`；旧 deadlineBefore/After 不变 | §9.3 A/§4/§10.2 #46 更新 |
| `SYNC_TOKEN_INVALID` | 早期清云端缓存含附件字节？/暂不删 | §4/§6.4：只清元数据缓存（tender/annotation/removed/附件索引），附件字节保留；removed 属元数据 | §3.5/§3.7/#9 改死 |
| 首次全量 removed | 早期无 `full` token 语义、仅靠客户端防御忽略 removed | §6.1/§6.2：token `full:true` 多页全程 `removed=[]`，仅 false 给 syncToken；单桶 all 不产 archived/unarchived | §3.3/§3.4/#8 更新（保留防御忽略） |
| 时间线事件 id | 早期新事件用冒号命名空间 | B6/§2.5：旧四类 `version-/claim-/job-/followup-`；新事件 `claim-release-/annotation-/feedback-/analysis-/export-/attachment-/audit-/opportunity-` | §4.3/§5.5/#6 更新；无冒号 |
| 批注 body | 早期 20000 码点 | B7/§2.4：MEDIUMTEXT，20k Unicode 字符且 ≤80k UTF-8 字节；`updatedAt=createdAt` | §2.3/§2.4/§6.1/§6.6/#28/#50 加字节上限 |
| 导出 | 早期只提 `exportId`/revision | B10/§2.6：`exportId`=真实 `radar_export.id` 入 ticket `eid`；下载仅更新该行；历史审计导出不进时间线 | §4.3/§5.1/#52 更新说明；桌面只当 opaque 并用 response.url |
| 能力探测 | 早期字段探测/delta404 | B12/§3.0-8/§3.1#0/§9.12：`/v1/me` capabilities 四布尔；缺失即 legacy；禁止 delta404 | §0.2/§1.3/§3.7/§5.5/#3/#51 更新 |
| 旧 v1 addendum 状态 | 早期「addendum 已解决」 | addendum superseded，列表批注计数与 `error.current` 显示名两条撤回；`importedItems` 升级并入 v1.1 | 全套引用改为 v1.1；§0.1/§0.2/§11.3 |

### 11.3 原 §11.3 缺口关闭记录（v1.1 最终状态）

1. **列表批注计数**：**撤回（P1 不做）**——桌面不得编造；仅详情/批注 tab 按 `GET /annotations` 已加载结果展示（§6.2）。
2. **`error.current` 显示名字段**：**撤回（P1 不加）**——固定键集按 §4；fallback 本地已知 `ownerName`/「已认领（其他成员）」，不显示短 userId；428/409 同（§5.3/§9.3 C/#39）。
3. **import 映射**：**已解决并升级**——`importedItems:[{sourceLocalId,tenderId,id}]` + `tenderRevisions`；顶层 revision 仅提示（§6.4/#40）。
4. **`source.snapshot`**：**已冻结** `{title,buyer?,deadline?,contentVersion?,fetchedAt}`（§8.1/#43）。
5. **工具写通道**：**已冻结方案 A**（contract §9.11；主进程唯一注入，`radar_tender.revision` 列 + 一次一 UUID key + 共享 `applyConflictCurrent`；§5.7/#41）。
6. **旧服务端能力探测**：**已冻结 `/v1/me.capabilities`**（§0.2 表 #1、§1.3、§10.2 #3/#51）。
7. **归档未认领回填（owner 裁定 2 / M-2）**：**保持现状**（仅 owner/`CanClaimAny`，不加豁免）；**桌面实现选择，非契约强制要求：未认领归档行（`claimedBy` 为空 + 归档态）在确认前固定提示 `只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。`（contract §4/§7.2/§9.16 允许确认前自行提示，非强制），判断不依赖当前用户 id/角色，已认领归档行不显示该通用提示；普通成员提交返回 403 后展示同文案常驻卡，请求计数 1、不重试（不自动重发、不提供重试动作）**（§4.3/§5.3/§5.6/§7.2/§9.16/#19/#58）。
8. **单桶 `archiveState=all`**：**合法**；单桶不产 archived/unarchived removed；sweep 排除 reject 命中 30；21 行历史 excluded 保持（§3.1/§3.4/§11.1）。
9. **批注无 ETag**：**已冻结**（按父 revision 联动；§6.5）。
10. **`attachmentsVersion` 解析完成 bump 重下载**：**已冻结不回退**（§7.3）。
11. **项目列表缓存/项目文件按账号过滤**：**已冻结**（§8.2 检查项 + §8.4 认领）。
12. **`archiveOverride` 不展示**：**已冻结**（§0.2/§11.2）。
13. **`version/contentVersion/attachmentsVersion/revision` 分工**：**已冻结**（§5.2/§7.1/#42）。
14. **`status.note` 本地 4000 校验**：**已冻结**（§5.6/#2/#24）。
15. **`feedback` 旧 `id` + `feedbackId`**：**已冻结**（§5.1）。
16. **`shared` 桶口径（M-1 限定 / contract @1f6e4d6fd（PR #76 已合并）§8.4#7、§9.1、§9.2）**：旧 OS 桶 `shared` 是唯一 shared；**迁移/账号切换本身不改动旧条目**（不自动迁移、不整体删除、不重写既有 `shared` 记录）；**允许在旧桶新增 `shared` 条目，以及 `archiveShared`/认领/`contact.delete` 等现有功能对旧桶 `shared` 记录做定向写入/更新/清除联系人引用（与今天行为一致）**；账号桶 schema 永不含 `shared`/`privacy`；`personal.load` 合并视图只读呈现旧桶 `shared`；已按此同步 §2.3/§2.4 路由表/验收与 `review-resolution.md`「M-1 限定」记录（190 行），无旧 shared 复制/认领进账号桶流程。
17. **428 `current` / 校验顺序**：v1.1 §3.0-7/§4 已冻结（§5.3/§5.5/#17/#21）；平台已统一 §3.1#9 analyses 为 ④ 归档检查先于 ⑤ `REVISION_CONFLICT`（§11.4；contract §3.1#9 已落文）。
18. **`SYNC_TOKEN_INVALID` 清缓存范围**：v1.1 §6.4 冻结只清元数据缓存（含 `radar_tender_removed`/附件索引）、附件字节保留（§3.5/#9）。
19. **首次全量多页 removed**：v1.1 §6.1/§6.2 用 token `full:true` 多页全程抑制 removed（§3.3/#8）。
20. **`scope=mine` 同名不同义**：v1.1 §9.10 只定义服务端=`claimed_by`、不得混入本地 manual；搜索态呈现由桌面定（§9.3 A/#46）。
21. **读 403 统一（contract §6.2/§6.3/§9.2 最终冻结）**：`FORBIDDEN`/`ACCESS_DISABLED` 读 GET 一律清云端元数据缓存+附件索引字节+重置 `syncToken`、置 `forbidden`，**不清登录令牌（仅 401 清）**；写 403 动作级不清缓存；§3.5/§4.2/§6.5/#10。
22. **附件旧副本口径（contract §9.4 最终冻结）**：旧键不再作为当前命中键，旧副本按 §7.2 配额保留或清理（§7.1/§7.2/§7.3/§0.1 #8）。
23. **analyses 顺序（R1）**：统一 ④ 归档检查先于 ⑤ `REVISION_CONFLICT`；桌面本地已禁归档行新分析并保留双码防御（§5.5/§11.4/#19）。
24. **本轮复审 N1–N7**：N1 批注读 403 统一进 §3.5（§6.5/#10）；N2 工具写二分（§0.2/§5.7/#41）；N3 userId 代际绑定（§2.3/§3.8/#53）；N4 手动项目不受账号过滤/不列未归属（§8.1/§8.2/§8.4/#35/#56）；N5 PATCH/DELETE If-Match 取渲染层捕获 expectedRevision（§5.2/§5.5/§6.3/#54）；N6 重试预算冻结（§3.7/§5.4/#47）；N7 认领专用 fenced 原子写 + 渲染层 forgetCachedProject（§8.1/§8.4/#35/#55）。

### 11.4 运维门禁与对齐现状

1. **无桌面侧契约缺口**：PR #73 与 PR #76 均已合入 main，当前契约基线 `@1f6e4d6fd145b7c2e4779bdf6820f4c5ced62262`（merge PR #76）：`contract-v1.md` v1.1 627 行（§8.4#7=L576/§9.1=L584/§9.2=L585 不变；含 PR #76「M-1 限定」）、`review-resolution.md` 190 行，已包含 PlatformOwner 三条追加口径与 R1–R5、M-1–M-12 修订（含 §9.14 手动/无 source 项目例外、§4 `ACCESS_DISABLED` 行按 §9.2 分支）；桌面设计已同步最终措辞。
2. **运维硬门禁（非契约/非桌面设计缺口）**：§10.2 生产 113 只读补核 + `radar_sequence`/10 万行 delta+首次全量压测通过前，`RADAR_ARCHIVE_SWEEP=off` 且不上生产；管理台前端与平台 supersede/新 admin 端点同批发布。桌面设计常量（limit=100、前台 60s/定时 5min）可按生产数据调整。
3. **桌面侧无其它未决项**：基线 `@1f6e4d6fd145b7c2e4779bdf6820f4c5ced62262`（PR #73 + PR #76 合并后；`contract-v1.md` 627 行、`review-resolution.md` 190 行）已定死 6 项契约、owner 裁定、B1–B12、Desktop 10 条缺口、`review-resolution.md` D-1–D-10 与 M-1/M-2/R1–R5；桌面不调用 `/api/v1/radar/*` 与 `/api/v1/radar/admin/*`（平台内部信封/路由/写矩阵/sequence 事务/迁移 repair 属平台实现，§11.2 已注明桌面无需改动）。


---

### 附：本文用到的关键现状证据（快速索引）

- 同步/列表：`apps/desktop/agents/tender-radar/surface/index.tsx:121-124`（附件键）、`:141-179`（状态）、`:464-534`（load/loadMore/失败清空/500 上限）、`:625-649`（详情回填）、`:1230-1242`（platform-status）、`:1344-1373`（附件读取缓存）、`:1377-1395`（detailActions）、`:1448`（同步状态）、`:1565-1582`（toast/modals）。
- 模型/类型：`apps/desktop/agents/tender-radar/surface/model.ts:7,24-31,53-64,146-178,1407-1432`；`packages/connectors/src/tender-radar/types.ts:6-25,63-103,118-120,170-183,217-244,293-310,397-400`；`normalize.ts:15,201-257`。
- 写路径/错误：`index.tsx:856-1006,1008-1028`；`api-client.ts:68-115,135-175,310-330,371-403`；`packages/connectors/src/tender-radar/client.ts:61-84,170-190,333-343,392-438`；`apps/desktop/electron/main/external-service.ts:139-142,225-252,617-620,730-782`；`external-service-registration.ts:24-25,151-222,243-357`；`apps/desktop/electron/preload/api-types.ts:100-101,584-618`。
- 本地存储/隐私/项目：`apps/desktop/electron/main/tender-radar-personal-store.ts:4,15-21,208-252`；`surface/personal-store.ts:123-146,273-275`；`electron/main/tender-radar-local-actions.ts:94-120,187-214`；`electron/main/agent-data-service.ts:88-105,165-173`；`electron/main/platform-session.ts:33,306-334,471-473,848-890`；`electron/main/settings.ts:54-70`；`electron/main/paths.ts:11-18`；`electron/main/workspace.ts:36-45`；`shared/bid-project/project-store.ts:48-53,171-180,183-199`；`shared/bid-project/project-list-cache.ts:26,41-42`；`electron/main/chat-session-titles.ts:170-183`；`electron/main/ipc.ts:333-352,373-410,3449-3504`；`shared/bid-project/tender-handoff.ts:200-216,383-406`；`agents/bid-writing/surface/index.tsx:1510-1560,2487-2530`；`agents/tender-radar/surface/bid-import.ts:317-395,450-454`。
- 反馈/设计规则：`DESIGN.md:100-135`；`apps/desktop/shared/feedback/index.tsx:1-36,39-54,86-157,173-244,267+`；`feedback.css:11-35`；`components/radar-forms.tsx:87-89`；`components/radar-toast.tsx:6-28`；`components/radar-detail.tsx:40,126,422-424,474,487-493,604,654-695,713-754,824-872`；`components/radar-list.tsx:107-188`；`docs/design/evidence-rules.md:1-80`；`apps/desktop/src/shell/PlatformSection.tsx:304,308`。

- 平台契约：`SparkiiRAG` main @`1f6e4d6fd`（PR #73 + PR #76 已合并）· `docs/design/radar-lifecycle-p1/contract-v1.md`（§1–§10；§8.4#7=L576/§9.1=L584/§9.2=L585）· `review-resolution.md`（190 行）；平台实现设计 `docs/design/radar-lifecycle-p1/platform-design.md`（634 行）。
