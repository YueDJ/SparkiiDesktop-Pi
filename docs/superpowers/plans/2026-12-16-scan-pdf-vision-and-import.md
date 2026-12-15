# 扫描/图片 PDF 附件可读：系统级修复设计（计划 v1，item 273）

现象：owner 导入「四校区直饮水设备租赁项目」到标书写作后读附件报错，被告知 PDF 是图片/没有文字层；owner 口径：**就算本地没有 OCR 也可以，模型都能识别图片**（不能把本地无 OCR 当结论/止步）。

## 1. 根因（只读调研已证实，详见 work-specs/2026-12-16-image-pdf-investigation.md）

四校区附件 `29f39279….pdf` 是合法扫描 PDF（5 页 3507×2480 DCTDecode 纯图片、无文字层/字体/ToUnicode）。本地 OCR 运行时其实完好：直接跑 `sparkii-document-parse.exe` 对该 PDF 副本 14.8s 成功提取 5 页中文。报错是三处叠加：

1. **桌面导入 idle-release 竞态（P0）**：`ipc.ts:2953` 在导入 `commit`（含 `parseOne` OCR）之前就给会话调度了 `sessionIdleReleaseMs=15_000`（`ipc.ts:1665`）；OCR 实测 14.8s，到点 `releaseSessionSlotInternal`（`:4465`）调用 `documentParseSupervisor.failSession` 把解析杀掉 → `input/29f….pdf.md` 没生成，`input/.index/chunks.json` 只剩 `[二进制资料…]` 占位。全程无解析日志/errors（supervisor 未接 logger）。
2. **交接路径失效（P0）**：`context-files.ts:91-117` 在 prompt 写入 `.sparkii-attachments/context-<id>/29f….pdf` 路径；`tender-handoff.ts:407-417` 导入后立即删除该 context 目录，但固化在首条 prompt 的路径没重写；智能体 `document_read` 读缺失路径 → pypdfium2 `FileNotFoundError` → 统一 `document parse failed`（`CONNECTOR_IO`），模型因此自述「PDF 里是图片读不了」。`system.md:5` 还假设 `input/` 同名 `.md` 一定存在。
3. **扫描 PDF 无「页图→视觉模型」通路（系统性能力缺口）**：当前模型 `deepseek-flash` 支持图片（Pi 模型目录 `input:[text,image]`，能力表 vision），但现有视觉向量只服务聊天 `image/*` 附件（nativeImage 缩≤2000px/4.5MB → RpcCommand.images 直传）；PDF 页图从未进入该链路。`document.read` 只走本地 OCR → 纯文本，且工具结果被 `packages/agent-host/src/pi-runtime-tools.ts:26-35` 统一 JSON.stringify 成纯文本，返回不了 image content block；`tool-registry.ts:184` 的 read `autoResizeImages:false`。OCR 失败/未就绪就只有报错，不会走模型视觉。另：平台侧 SparkiiRAG DeepDOC 解析 2 分钟超时（`internal/radar/attachment/service.go:44,477-505`，parseStatus=failed `buildLayout: context deadline exceeded`），平台没有附件正文。

## 2. 设计目标

- 真实四校区附件导入后能拿到附件正文并被标书写作/智能体读取；**扫描图片 PDF 在模型支持 vision 时走页图→视觉模型识别**，不依赖本地 OCR；本地 OCR 保留为离线兜底。
- 导入解析不被 idle release 误杀；首条 prompt 不再给已删除路径；错误如实可操作、可观测。
- 隐私/审计：日志/审计/错误中心不落附件正文/base64 图片；模型拿图仅在本轮识别所需（与文本送模型同等级）；来源/页码标注不伪造。

## 3. 方案（系统级，分四块）

### A. 修导入生命周期竞态（`ipc.ts` / document-parse supervisor）
1. 导入会话在 `importTenderHandoff` 完成（commit/notify）**之前不得启动 15s idle release**：把 `scheduleIdleRelease(sessionId)` 移到导入命令完成/失败收尾之后，或用导入中 refcount（`beginImport/endImport`）禁止 idle release。
2. 即使 idle release 触发，`releaseSessionSlotInternal` 在 `documentParseSupervisor` 对该 session 有活跃/排队解析任务时必须推迟/跳过 `failSession`（或仅在用户停止/切会话显式取消时杀解析），不能因空闲释放误杀解析。
3. 解析进度/完成刷新 idle 计时；supervisor 接 logger/errorReporter：失败/被杀记录非敏感诊断（session、文件名、耗时、页数、error code，不记正文），导入解析失败写日志 + 项目状态/可见反馈，不只一闪 toast。
4. 测试：慢解析（>15s，模拟 16–20s）导入期间不被 idle release 杀；导入完成后 `.md` 写入索引；正常 fast parse 不回归。

### B. 修交接提示路径与错误分级（`context-files.ts` / `tender-handoff.ts` / `document-read.ts` / `system.md`）
1. 首条 prompt/context 里的附件路径必须在导入后指向最终工作区 `input/<name>`（把 context 路径重写/替换为 input 路径，或在 handoff 消费后生成/更新 prompt prefix）；删除 context 目录前确保不再有已失效路径引用；`handoff.json` 同样不指向已删目录。
2. `system.md` 不假设 `input/<name>.md` 一定存在：优先读已解析 `.md`（平台/本地/视觉产物），否则用 `document.read input/<name>`；扫描件/解析未就绪时按新视觉/OCR 路径处理。
3. `document-read.ts` / document-parse 错误分级：缺文件（FILE_NOT_FOUND/路径失效，提示读 input/ 下原件或重新导入）、不支持、加密、OCR 失败、被中断(ABORTED) 等，输出可操作中文且保留既有文案测试约束（不暴露内部 worker/OCR/Paddle 词、裸 `document parse failed`）；解析失败/路径失效写日志可查。
4. 测试：导入后首条 prompt 只含 `input/` 有效路径、不含已删 context 路径；缺失文件/损坏/加密分别给出具体错误；现有 copy 测试不回归。

### C. 扫描/图片 PDF → 视觉模型（核心系统方案，兼容无本地 OCR）
目标链路（优先直接让模型看图，本地 OCR 作兜底）：对无文字层扫描 PDF/图片附件，把 PDF 逐页渲染为页图（复用运行时 pypdfium2 + PIL；长边 ≤2000px、JPEG q80、单页 ≤4.5MB，与模型图像限制匹配），按页送入当前支持 vision 的模型识别内容。
1. **页图生成**：扩展 document-parse 子进程或主进程新 IPC（如 `renderPdfPages`/`document.read` 的 images 能力），输出每页 JPEG（base64 仅在内存/临时缓存），标注页码/总页数；限制单次页数（如默认 ≤10–20 页，超限返回已识别页数+剩余提示）；不修改原 PDF。
2. **送模型（工具结果支持 image content block）**——推荐把 `document.read` 做成对扫描/无文字层/OCR 失败 PDF 返回 `{text?:..., images:[{page, data, mimeType}]}`，并扩展：
   - `packages/connectors` ToolResult/data 形状与 `apps/desktop/electron/main/document-read.ts`；
   - `packages/agent-host/src/pi-runtime-tools.ts` `toolExecutionResult`：识别图片结果时返回 Pi 支持的 content blocks（文本+image blocks，参见 Pi `read.js` 返回 `{type:"text"}`+`{type:"image"}`），不再统一 JSON.stringify 吞掉图片；
   - 检查 Pi 运行时对 tool result 图片的透传/持久化：**图片/base64 不得落会话 JSONL/日志/审计/知识缓存**；如在 Pi 会持久化 tool result，需像 knowledge redaction 一样在磁盘序列化层剥离图片（保留页码/engine 元数据占位，后续续聊可重新调用读取），内存本轮模型仍拿到图。
   - 备选可行落地：若 Pi tool result 图片路径风险大/受限，可把页图写到工作区隐藏缓存目录（如 `.sparkii-cache/pdf-pages/<hash>/page-01.jpg`，不参与导出/索引），`document.read` 返回页图路径并提示模型用 `read` 逐页读（Pi read 已返回 image block；预缩放已满足限制；注意 `autoResizeImages:false` 需自行保证尺寸）。二选一由架构师评审/实现验证，优先原生 image block。
3. **选路策略**：文本型 PDF 仍走 native/document-read 原路径（不 OCR/不视觉）；扫描件/无文字层：本地 OCR 可用则默认 OCR（离线、无额外费用，~15s/5页），但 OCR 失败/不可用/超时/低质量时**自动回落视觉模型**；当本地无 OCR 模块/运行时也能直接走视觉；模型 `supportsImages=false` 或离线且无 OCR 时给明确可操作错误（不伪造内容）；`document.read` 结果标 `engine`（native/structure OCR/vision）与页码来源；模型不确定/页图不清/截断显式说明。
4. **上限/隐私**：页图/页数限制与超时；不发原 PDF 给模型只发页图；日志/审计只记 engine/pages/score/error 文件信息（不记图片/base64/正文）；审计 `document.read` 摘要保持非敏感。
5. **测试**：真实扫描 PDF 只读副本（或等价 fixture）a) document.read 返回文本/页图并被工具层转成 image blocks（mock 模型断言收到图 + 页码/文本）；b) 无 OCR/OCR 失败时走视觉；c) 模型不支持 vision 明确错误/回落 OCR；d) 文本 PDF 仍 native；e) 页数/大小上限、加密/损坏/缺文件错误；f) 日志/审计/会话 JSONL 无 base64/正文；g) 若采用落盘页图方案，导出/索引/项目文件树不收录隐藏缓存。
6. 视觉调用会产生模型 token 成本/联网；本地 OCR 保留为离线默认/兜底（owner 口径允许本地没 OCR，但现有 OCR 仍可用）。

### D. 平台侧（SparkiiRAG，需 PlatformOwner/平台配合，不在 Desktop PR）
- 雷达附件 DeepDOC 解析 2 分钟超时导致 `parseStatus=failed`；建议提高/可取消超时、失败异步重试、对无文字层 PDF 改走 OCR/VLM 解析器或视觉模型，并在详情/L3 区分「平台未解析」与「文件不可读」、可回填 parsed evidence。已同步 PlatformOwner。
- Desktop 不依赖平台 parsed 文本：本地 OCR/视觉兜底独立可用；不等待平台修复即可读附件。

## 4. 涉及文件（预期）
- `apps/desktop/electron/main/ipc.ts`（idle release/import refcount、document parse supervisor logger、render pages IPC/图片附件）
- `apps/desktop/electron/main/document-read.ts`（扫描/无文字层→pages/images、错误分级、engine 元数据）
- `apps/desktop/electron/main/document-parse-rpc.ts`、`document-parse-supervisor.ts`、`packages/document-parse/...`（render pages/OCR 可用性/错误码/日志）
- `apps/desktop/shared/bid-project/material-import.ts` / `tender-handoff.ts`（解析失败记录、prompt 路径）
- `apps/desktop/electron/main/context-files.ts`、`packages/agent-host/src/pi-runtime-tools.ts`、`tool-registry.ts`、`pi-sdk-runtime`/`pi-runtime`（image content block 透传/磁盘脱敏，若选隐藏页图方案则 cache 目录/read 路径）
- `apps/desktop/agents/bid-writing/agent/prompts/system.md`（读附件指引/扫描件）
- 测试：ipc/document-read/agent-host/material-import/tender-handoff/扫描 PDF fixture 等。
- 落库计划 `docs/superpowers/plans/2026-12-16-scan-pdf-vision-and-import.md`。

## 5. 验收硬指标
1. 真实四校区附件（只读副本）导入：解析不被 idle release 杀，input 下有带页码的可检索结果（OCR 或视觉），索引不再是纯二进制占位；time >15s 的慢解析不回归。
2. 导入后首条 prompt/context 只引用有效 `input/` 路径；对缺失/失效路径 `document.read` 返回可操作中文错误，不是裸 `document parse failed`。
3. 无本地 OCR/OCR 失败/无文字层扫描 PDF：在模型支持 vision 时页图送到模型并识别（测试+e2e fixture），标 `engine:"vision"`+页码；本地 OCR 可用时离线兜底仍可；文本 PDF native 不变；不伪造内容。
4. 日志/审计/会话 JSONL 无附件正文/base64/图片；审计仅非敏感摘要。
5. 平台侧问题已反馈（DeepDOC 超时/evidence 回填），不阻塞 Desktop 修复。
6. 真机复验：用真实扫描附件（副本）走读附件，能拿到识别内容/页图给模型；演示可说明能力（模型识图 + 本地 OCR 离线兜底）。

## 6. 架构评审记录
- 2026-12-16 首轮：**PASS with required edits**（R1–R3 已并入下方 v2；完整评审 `2026-12-16-scan-pdf-arch-review-result.md`）。

## 7. 计划 v2 修订（R1–R3 已定死的实现口径）

### R1-A 导入生命周期精确语义
- **A1**：`ipc.ts:2953` 的 `scheduleIdleRelease(sessionId)` 从 `createSession` host 移到导入 commit 成功之后（`importTenderHandoff` 返回后）；createSession 失败 / commit 失败 / rollback / notify 失败都要在 `finally` 清理 import refcount/timer/prefix，失败路径不留下 15s timer 或 refcount。
- **A2**：不要在 `releaseSessionSlotInternal` 无条件跳过 `failSession`。保留显式 `sparkii:releaseSessionSlot`、`abortChat`、`stopSessionRuntimeOwned`、删会话的 `failSession` 语义；仅 **idle 回调** 在 `importInFlightSessions.has(sessionId)` 或 `documentParseSupervisor.hasActiveJobForSession(sessionId)` 时延迟重排（+15s），不立即 release。
- **A3**：`document-parse-supervisor` 增加 job timeout（默认 120s 可配，按页可动态；超时 failJob 并记录）避免挂死占槽；`ipc.ts:1489` 注入结构化 logger（非敏感字段 `sessionId/fileName/phase/page/total/elapsedMs/errorCode`，不记 stderr 原文/正文/base64/绝对路径）；`failSession/stopCurrent/超时/退出` 可观测；导入解析失败写 logger + 项目可见状态，不只瞬时 toast。
- **A4**：普通 `createSession`（非导入）仍 15s idle 回收不回归；保留 `ipc.test.ts:4699-4733` 显式 release 先 failSession 测试；更新导入路径既有 15s 断言（`ipc.test.ts:2463-2503`）为导入完成后才 15s。

### R1-B 交接路径/提示/错误分级
- commit 成功后由主进程用 `importTenderHandoff` 返回的 `saved`（原始名→实际 `input/<saved>`，含 `_2` 重命名）重建 `pendingContextPrefixes`：保留 `promptContextPrefix(handoff.promptContext)` 的 tender 数据，把附件改为相对 `input/<saved>` 路径，**删除 `<context-file path=.sparkii-attachments/context-…>` 与 `<handoff file=…/handoff.json>` 两行**（两者都指向将删除目录）。
- `promptSession`（`ipc.ts:3515`）注入前做通用校验：prefix 中引用的 context 文件不存在时按 workspace `input/` 同名文件重写/丢弃 context/handoff 行，并把修正后的 prefix 写回 `pendingContextPrefixes`；覆盖 legacy 渲染层路径 `surface/index.tsx:1486-1510` 与旧会话重试。
- `material-import.ts` 导入失败持久反馈/日志；`system.md:5` 改为：`.md` 存在则优先读；不存在/扫描件用 `document.read input/<原件>`（支持本地 OCR / 页图识别）；平台 `parseStatus=failed` 不等于本地不可读；模型按页/文件引用来源，不确定/图不清如实说明。
- `document-read.ts` 错误分级：先 file stat/可读检查（缺失/目录/权限），保留 `probePdf`/`ParseRpcError` 的 code（缺失/加密/损坏/不支持/中断/超时/解析器未就绪/磁盘满/停止），映射可操作中文；不得裸 `document parse failed`，不得含 `worker|sidecar|OCR|Paddle|JSON-RPC`（保持 locked copy 测试），失败写非敏感日志；`parseDocumentPreview` 返回结构化 code。
- 测试：真实 `promptSession` 首条 finalText 只含 `input/<actual saved>`（含 `_2`）、不含 `.sparkii-attachments`/`handoff.json`；legacy 路径同断言；缺失/目录/加密/损坏/不支持/中断/超时错误文案与 copy 负向断言；`material-import`/`system.md` 测试更新（同步 `bid-writing-material-import.test.ts:141-161`、`bid-writing-surface.test.tsx:640-661` 的新文案断言）。

### R2 视觉链路（选定 Pi 原生 tool-result image blocks）
- **选型**：Pi 1.5 原生 tool result `{content:[text, {type:'image',data,mimeType}, ...]}`；隐藏页图+read 仅作备选且不准写进 workspace 可导出/索引目录；本实现按原生 image blocks。
- **images 独立通道**：ToolResult/document.read 结果增加独立 `images` 字段（`{page,total,mimeType:'image/jpeg',data,width,height,bytes}`），`pi-runtime-tools.ts` 返回 text（JSON 中 images 只留在 `{page,mimeType,width,height,bytes}` 元数据，**绝不含 data/base64**）+ Pi image content blocks；`workflow.ts` 与 `parseDocumentPreview` 不返回/剥离 images；`pi-runtime-tools.ts` 工具定义 execute 接 Pi 第 3–5 参拿 `ctx.model.input/inputLimits`。
- **能力门控**：模型能力/图像限制经 `pi-runtime-transport.ts`/`pi-sdk-runtime.ts`/`ipc.ts` 传到 main；仅当 `ctx.model?.input?.includes('image')` 时才生成/返回页图；不支持 vision：有 OCR 文本则返回文本+低质量提示，无 OCR 文本则明确可操作错误（换支持图像的模型/转文字版/重试），不能依赖 Pi 静默丢图。
- **脱敏全覆盖（硬断言）**：
  1) 磁盘 JSONL：扩展 `knowledge-redaction.ts` 的序列化/getBranch 克隆，对 `document_read`/`document.read` toolResult 删除 image blocks 并保留页码/engine 文本占位；scrub 兜底同样处理；
  2) **仅本轮**：实现 turn_end/响应后通过 Pi `appendContextEdit` 把该 toolResult 投影替换为文本占位（若 Pi API 限制则如实写清并做机制测试；优先实现“仅本轮”，后续续聊需重新 document.read）；
  3) 实时事件：`ipc.ts` 转发 renderer 的 chat-event 前克隆剥离 toolResult image blocks；`ToolCard.tsx` 不展示 base64（显示页码占位/元数据）；
  4) 日志/审计/errors/索引：`documentReadAuditSummary` 只记 fileName/engine/pages/score/error code，不记 images/base64/正文/绝对路径；日志 error message 不含 base64/stderr 原文；
  5) `DocumentEngine` 类型/RecognitionQuality/chat-timeline-rows/bid-writing/contract-review 支持 `vision` engine 标签。
- 负向测试：session JSONL、getBranch/snapshot、renderer 事件、ToolCard 渲染、日志、errors.db、audit.db、workflow session JSONL、`input/.index/chunks.json` 均断言无 base64/页图/附件正文；workflow/parseDocumentPreview 无 images；compaction 无图片；仅本轮后续轮次投影无 image 且可重新调用读取。

### R3 运行时解耦/页图协议/选路真值表/验收口径
- **运行时**：把页图渲染能力与 OCR 模型就绪解耦：`document-parse-layout.ts` 的 `needsDocumentParse/DOCUMENT_PARSE_NOT_READY` 不能挡住 render；新增 `/render` 或 parse mode=pages NDJSON 协议（fake 模式产确定性小图；每页 frame/小批量；错误码 FILE_NOT_FOUND/ENCRYPTED/CORRUPT/UNSUPPORTED/TIMEOUT/ABORTED/PAGE_LIMIT）；`pypdfium2`+`Pillow` 作为明确依赖（`requirements-light.txt` 加 Pillow，冻结校验 PIL/pypdfium2 存在），OCR models READY 缺失仍可 render（exe 在即可；缺 exe 时单独明确错误）；渲染与 OCR 共用 supervisor 串行，支持停止/超时/取消/子进程崩溃恢复。
- **页图规格**：按模型 `inputLimits.images.resize`（缺省 2000×2000、4,718,592 bytes、JPEG q80）计算 pdfium scale；输出 JPEG q80 后实测 bytes，超限降 q(70/55/40) 或再缩边，仍超限该页报错不硬送；不落 workspace；默认每次最多 **5 页**，`document.read` 支持 `pageStart/pageLimit`（或 pages），返回 `truncated/remainingPages/nextPage`，不静默截断；单页/总字节/超时限制；逐页释放内存。
- **选路真值表**（写进实现/测试）：
  | 条件 | 行为 |
  |---|---|
  | 文本层充足 PDF/DOCX/XLSX/TXT | native 原路径，不 OCR/不渲染页图 |
  | 扫描/无文字层/图片 + OCR 可用（models READY） | 默认本地 OCR（离线低成本），`engine:'structure'` + 页码；低质量文本保留+低质量提示（不丢弃） |
  | OCR 不可用/未就绪/被杀/失败/超时/空结果/低质量低于阈值（可配）+ 模型支持 vision | 渲染页图→Pi image blocks，`engine:'vision'` + 页码范围/总页数；不伪造正文，提示按页引用 |
  | OCR 失败/空且模型不支持 vision | OCR 有文本则返回文本+提示；无文本则明确可操作错误（换视觉模型/转文字版/重试），不返回 images |
  | 离线 + OCR 可用 | OCR 成功（离线兜底） |
  | 离线 + 无 OCR/OCR 不可用 | 明确错误（区分离线/模型未响应，不假装识别） |
  | 用户主动停止/切换会话/删会话 | 杀解析/渲染并返回停止（保留 locked 文案/测试），不自动转 vision 重试；仅 idle 回收不杀 |
- **验收口径修订**：无 OCR 时 `document.read` 视觉当轮识别，**不要求自动生成 .md/索引**（导入阶段索引可为占位，system.md 引导 document.read 原件）；OCR 可用时导入应正常落 .md/索引（且 >15s 慢解析不被杀）。现有已坏项目 `keen-harbor-jin` 不自动重建 .md/索引；同一项目新问/新会话 `document.read input/29f…pdf` 应能成功（OCR 或 vision）；重新导入/回填才重建索引；验收报告如实写明。
- **真实四校区附件**：仓库用等价扫描 PDF fixture；真机/只读验证用 `keen-harbor-jin/input/29f….pdf` 副本，不入库、不修改 owner 项目。

### 测试矩阵（R1–R3 补齐，必做）
1. A：慢解析 16–20s 导入期间 idle 不杀、`pool.release` 未调用、.md+索引含正文；commit 后 15s 正常回收；createSession/commit/rollback/notify 失败无 timer/refcount 残留；显式 release/abort/删会话仍杀；解析 timeout 释放并有日志；多附件不误杀；普通 P9 createSession 15s 回收保留；否定式断言删修复退回旧行为。
2. B：真实 promptSession 首条 finalText 只含 `input/<actual saved>`（含 `_2`）不含旧 context/handoff；legacy 同；缺失/目录/加密/损坏/不支持/中断/超时错误中文且不含内部词/裸 document parse failed；material-import/system.md 断言；locked copy 测试保留。
3. C 工具/隐私/页图/选路：toolExecutionResult text+image blocks、text JSON 无 base64；无 images 工具结果不变；openai-completions/provider 层断言 image_url/不支持时不传；渲染尺寸/JPEG/字节/降质量/页数续读/加密损坏缺失超时取消/子进程崩溃/fake 协议/OCR 缺失仍 render/5 页 300dpi benchmark；文本 PDF native 不 OCR/render；扫描 OCR 成功/失败回落 vision/无 vision 明确/离线/用户停止；隐私负向全覆盖（JSONL/getBranch/事件/ToolCard/日志/errors/audit/index/workflow/compaction）；仅本轮投影替换测试；`vision` engine 类型显示测试。
4. 真实副本人工/e2e 验证记录。

