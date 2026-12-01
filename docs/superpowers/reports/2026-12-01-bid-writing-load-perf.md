# 标书写作历史信息加载性能诊断与修复

日期：2026-12-01

## 结论

根因不是 `project.json` 或章节读取，而是历史会话目录没有缓存：每次 `listChatSessions` 都通过 Pi `SessionManager.listAll` 全量读取并逐行解析所有会话 JSONL。壳层与标书 surface 在一次打开过程中会重复请求历史目录，因此相同的全部消息被解析多次。

## 证据与调用链

1. 标书 surface 挂载时，`apps/desktop/agents/bid-writing/surface/index.tsx:215-242` 的 `refreshProjects` 请求 `listChatSessions('bid-writing', { includeEmpty: true })`，再按工作区读取项目文件。
2. 绑定项目后，`apps/desktop/agents/bid-writing/surface/index.tsx:425-436` 为项目对话列表再次请求完整历史目录。
3. 壳层导航/打开会话也调用 `refreshSessions`：`apps/desktop/src/App.tsx:395-399`、`:493-496`、`:585-590`。所以一次进入通常会触发多次目录 IPC，而非一次。
4. 主进程 `apps/desktop/electron/main/ipc.ts:2302-2307` 每次收到 IPC 都无条件执行 `listPiSessions(...)`，没有缓存或并发去重。
5. 修复前 `packages/agent-host/src/session-catalog.ts:20-31` 直接调用 `SessionManager.listAll`。当前依赖 `@earendil-works/pi-coding-agent@1.5.0` 的 `dist/core/session-manager.js:493-560` 对每个文件创建读取流，`:506-539` 遍历每一行、解析 entry，并将所有用户/助手消息文本放入数组，最后还在 `:560` 拼接全部消息。Sparkii 的列表响应只需要首条消息和消息数，却支付了全部历史内容的 IO、JSON 解析和字符串累积成本。

另有小规模的项目元数据读取（主进程无标题回退 `ipc.ts:2370-2377`、surface 每工作区一次 `readProject`），但它们不是大历史 JSONL 被反复解析的根因，本次不顺带改写。

## 量级

设 JSONL 文件数为 N、总行数为 L、总字节数为 B、一次打开触发目录请求 K 次：

- 修复前：每次请求为 O(B) 文件 IO + O(L) 行解析；一次打开为 O(K×B)。20 个会话即每次至少读取 20 个完整 JSONL，K 次就重复 K 遍。
- 修复后冷启动：仍做一次 O(B) 全量扫描。
- 修复后目录未变：每次仅 O(N) 次元数据 `stat`，不读取 JSONL 内容；同目录并发请求共享一次扫描。

## 纯 Node 基准

未启动 Electron。使用 Windows、Node v22.23.2，直接调用真实 `listPiSessions`。合成 20 个 JSONL，每个 1,500 条消息，文件内容含中文；单次目录共 30,040 行、58,167,320 字节（约 58.2 MB）。连续调用 4 次，模拟壳层与 surface 的重复目录请求。

| 版本 | 第 1 次 | 第 2 次 | 第 3 次 | 第 4 次 | 合计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 修复前 | 1399.6 ms | 1221.3 ms | 1192.7 ms | 1097.8 ms | 4911.4 ms |
| 修复后 | 1155.0 ms | 1.5 ms | 1.3 ms | 1.4 ms | 1159.2 ms |

修复前 4 次共读取/解析约 232.7 MB。修复后仅第一次读取完整内容，4 次总耗时下降 76.4%；目录未变时后续调用从约 1.1–1.2 秒降至约 1.4 ms。首次扫描耗时差属于冷缓存运行波动，方案没有声称降低冷启动全量解析成本；进程内缓存不跨应用重启。

## 修复

修改 `packages/agent-host/src/session-catalog.ts:22-86`：

- 以绝对会话目录为键缓存 `PiSessionSummary`。
- 指纹包含 JSONL 文件名、大小、`mtimeNs`、`ctimeNs`；追加、重写、改名、删除会失效，不依赖 JSONL 文件名与内文 `session.id` 相同。
- 指纹未变时返回摘要副本，避免调用方修改字符串或 `Date` 污染缓存。
- 相同目录、相同指纹的并发扫描共享 Promise；旧扫描完成不会覆盖更新的扫描。
- 未引入依赖，不改变 IPC 形状、会话归属、排序、空会话或项目文件读取逻辑。

## 补充审计线索核实

1. **壳层重复全量目录：确认，属于本次根因的调用放大器。** `App.tsx:395-399` 的 `_agentId` 未参与查询，始终请求全部 profile；`:554-557` 启动时对每个智能体各刷新一次，打开/切换会话也会刷新。因此 A 个智能体启动即产生 A 轮完整目录请求，本次目录缓存直接消除这些请求中的重复 JSONL 内容解析。`project.json` 部分需修正表述：`:411-437` 用 `workspaceNames` 按工作区去重，是每轮每工作区一次而非每会话一次，但不同工作区仍串行 await，且每轮都会重读；这是保留的次要小文件开销。
2. **全章节读取与尾沿重载：确认，属于工作台内容加载的独立次要开销。** 初次绑定时 `surface/index.tsx:377-395` 并行读取 C 个有文件的章节，`:403-408` 又单独读取当前章节，所以当前章节可能重复读取。`session.entries` 每次变化都会重置 `:502-506` 的 1.5 秒定时器；尾沿触发 `:468-500` 后会重读项目、全部章节、当前章节并刷新项目目录。其量级为每轮 O(C) 个章节 IPC/文件内容，而不是全部会话 JSONL；它影响已进入工作台后的响应，不是历史项目列表每次打开慢的根因，本次未扩大修复范围。
3. **会话加载 effect 无代际保护：确认存在，但排除为本次稳定复现慢的直接原因。** `surface/index.tsx:387-423` 没有 cancelled/generation 检查，快速切换 session 时旧异步结果可能覆盖新状态，旧会话的后续读取也无法取消。这主要是状态一致性风险，并可能产生无效读取；没有证据表明它会造成“每次打开都慢”，建议作为后续独立正确性修复，不与本次目录缓存混在一起。

## 测试

`packages/agent-host/test/session-catalog.test.ts:82-122` 新增回归覆盖：

- 未变目录只调用一次 `SessionManager.listAll`，调用方不能污染缓存；文件变化后重新扫描。
- 两个并发目录请求只产生一次底层扫描。

验证结果：

- `pnpm vitest run packages/agent-host/test/session-catalog.test.ts`：1 文件、5 测试全部通过。
- `pnpm vitest run apps/desktop/test/bid-writing-*`：6 文件、62 测试全部通过。
- `pnpm exec eslint packages/agent-host/src/session-catalog.ts packages/agent-host/test/session-catalog.test.ts`：通过。
- `pnpm exec tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck --types node packages/agent-host/src/session-catalog.ts`：通过。
- `pnpm -r --if-present run typecheck`：`packages/ui` 通过，desktop renderer 的第一段 `tsc` 通过；既有 `apps/desktop/electron/main/security/docx-compile-service.ts:47,50` 无法解析未声明为 desktop 直接依赖的 `docx`，使 electron 类型检查失败。`apps/desktop/package.json` 与 `origin/main` 完全一致，本次未修改该无关依赖问题。
- 额外运行 `pnpm vitest run apps/desktop/test/ipc.test.ts` 时，同一既有 `docx` 解析缺失导致套件收集失败（0 测试执行），不是本次测试断言失败。

## 影响范围

所有 `listPiSessions` 调用方都受益，包括标书历史列表及主进程按会话 id 查找 Pi 文件。完整 `openChatSession` 仅在真正打开某个历史会话时读取该会话条目，本次没有改动其时间线语义。
