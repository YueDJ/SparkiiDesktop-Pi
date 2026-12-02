# 主进程会话列表：`sparkii:listChatSessions` 3.8s → 毫秒级

日期：2026-12-03
范围：`apps/desktop/electron/main/`（仅 listChatSessions 相关）、`packages/agent-host/src/session-catalog.ts` 与其测试
基线：`main` @ `bae600a`
前情：`docs/superpowers/reports/2026-12-03-bid-list-cache.md` 已经指出「目录 IPC 里逐会话串行补
`project.json` 标题」是首屏的大头，但当时只绕开了表面等待，主进程这一段没动。

## 结论

- 真机 8 会话首调 3770ms、二调 2487ms 里，**二调那 2.5 秒几乎全是标题回退**：8 次串行
  fenced `project.json` 读，每次准入 ≈ 89 次规范路径探测（本机实测 45.7ms/次，真机约 310ms/次）。
- 现在：**同一工作区只读一次、4 路并发、并按 `project.json` 的 mtime 缓存**。
  20 会话 / 10 工作区：旧写法 913ms（本机，真实探测器）→ 冷扫 148ms → 预热 **1ms（0 次读、0 次探测）**。
- 会话目录本身不是串行点：`listPiSessions` 早有指纹缓存，pi SDK 也是 10 路并发解析；本轮只把
  它的行为用计数器钉成测试。

## 串行点（逐个量化）

| # | 位置 | 实测 | 处理 |
|---|---|---|---|
| 1 | `ipc.ts` 末尾「无标题会话 → `workspaceFiles.execute('read','project.json')`」的 `for await` | 每次准入 89 次 `pathProbe.inspect`；本机 45.7ms/次，真机 ~310ms/次；8 会话串行 ≈ 2.5s | 改成按工作区去重的批量解析（4 路并发 + mtime 缓存），命中时 0 次准入 |
| 2 | `listPiSessions` → `SessionManager.listAll` | 指纹未变时 0 次解析（`parses=1`、`cacheHits=1`）；冷扫描由 pi SDK `listSessionsFromDir` 以并发 10 解析 | 逻辑不动，新增 `sessionCatalogStats` 计数器把「二次调用不重解析」钉进测试 |
| 3 | 每行 `rt.chatSessions.get(id)` + `rawPiSessionFile(id)`，且 `list()` 调两遍 | 20 行 ≈ 60+ 次同步 SQLite 往返 + 每行脱敏（µs 级，白给） | 一次 `list()` 快照 + 内存 Map，未命中才回落 `get()` |
| 4 | `adoptOrphanPiSession` 在循环里串行 `await` | 只对孤儿会话触发，一次 sqlite 写 + 一次密钥文件读 | 语义不动（影响面小，不动更安全） |
| 5 | 过滤 / 排序 | 纯内存 | 不动 |

## 改法

- 新增 `apps/desktop/electron/main/chat-session-titles.ts`：`createProjectTitleResolver`
  - 按 `workspacePath`（大小写/分隔符归一）分组，**一个工作区一次 fenced 读**，一次读的结果灌给该工作区所有无标题行；
  - 并发上限 4（与标书 surface 自己的 4 路一致），并发调用同一工作区用 in-flight Promise 合并；
  - 缓存 `{ mtime, title }`，上限 512 条，按插入顺序淘汰；
  - 读到拒绝/异常时保留旧缓存值，行保持无标题（与原来「静默回落」一致）；
  - 内容仍走 fenced `workspaceFiles.execute('read', { sessionId, path: 'project.json' })`，**只按 sessionId，
    绝不按裸路径读**；直接碰的只有 `project.json` 的 mtime（不读内容、不出主进程）。
- `ipc.ts`：`listChatSessions` 改成一次 `rt.chatSessions.list()` 快照；标题回退改调 `resolveProjectTitles.apply(mapped)`。
  返回形状、`includeEmpty` 语义、`profileId` 过滤、`updatedAt` 排序、孤儿收养全部保持原样。
- `session-catalog.ts`：缓存逻辑未改，新增导出 `sessionCatalogStats` / `resetSessionCatalogStats`
  （`scans` / `parses` / `cacheHits` / `coalesced`），供测试与报告取证。

## 前后对照

本机（真实 `createWindowsPathProbe` + 真实 `windowsProtectedRoots`，20 会话 / 10 工作区）：

| 写法 | 读次数 | 探测次数 | 耗时 |
|---|---|---|---|
| 旧：逐会话串行（按单次实测 45.7ms/89 次探测外推 20 次读） | 20 | 1780 | 913ms |
| 新：冷扫（按工作区 + 4 并发） | 10 | 890 | 148ms |
| 新：预热（缓存命中） | 0 | 0 | 1ms |

`ipc.test.ts` 的端到端用例（20 会话 / 10 工作区，桩探测器）：冷 20ms（10 次读）、预热 2ms（0 次读、探测不增）。

真机外推（按真机 2487ms / 8 次读 ≈ 310ms / 次）：

| 场景 | 旧 | 新 |
|---|---|---|
| 8 会话 / 8 工作区，首调 | ≈ 2.5s（+JSONL 解析） | ≈ 0.6s（2 轮 × 4 并发）→ 二调起 ≈ 0 |
| 20 会话 / 10 工作区，首调 | ≈ 6.2s | ≈ 0.9s |
| 20 会话 / 10 工作区，缓存命中 | ≈ 6.2s | 个位数 ms（只 stat 10 份 project.json） |

## 失效规则

- **会话目录**：`catalogFingerprint`（文件名 + `size` + `mtimeNs` + `ctimeNs`，`bigint` stat）变化即重解析。
  新增会话（新文件）、改名（追加 header 写盘）、归档（DB 写入并追加 jsonl）都会改变指纹 → 下一次调用拿到新值。
- **`project.json`**：每次列表调用对该工作区做一次 `stat`；mtime 变化 → 重读并覆盖缓存，不变 → 0 次准入。
  文件缺席/被拒也按 mtime 记录（负缓存），文件出现后 mtime 变化即重读。工作区被隐私脱敏（路径变成标记）时
  `stat` 不到 → 负缓存，不会误读。
- **进程内**：缓存属于 `registerIpc` 的那次注册，随运行时重建而清空。

## 验证

- `pnpm -r --if-present run typecheck`：全绿（`packages/ui`、`apps/desktop`）。
- `apps/desktop/test/ipc.test.ts`：195 passed。
- `packages/agent-host/test/session-catalog.test.ts`：6 passed；`apps/desktop/test/chat-session-store.test.ts`：16 passed。
- `apps/desktop/test/chat-session-titles.test.ts`：10 passed（含一条只在 win32 跑的诊断用例，打印上面的真实探测器数字）。
- 新增/加固的钉子：
  - 同一目录二次调用不重复解析（`parses` 停在 1、`cacheHits` 变 1、耗时 < 300ms），改一份 jsonl 后重新解析并拿到新内容；
  - `project.json` 读按工作区去重（20 会话 → ≤10 次读），并发峰值 ≤ 4；
  - 预热调用 0 次 fenced 读、探测次数不增、耗时 < 300ms；
  - `project.json` 改名（mtime 变化）后只重读该工作区并返回新标题；新增会话后行数 +1 且沿用同工作区缓存标题、不新增读；
  - 返回字段与旧版完全一致（`id/title/firstMessage/profileId/workspacePath/updatedAt/piFile/pinned/archived/sortOrder/empty`）。

## 后续（本轮不做）

- 89 次探测/准入来自 `admitWorkspace`：对每个 protected root 各做一次 `isSameOrDescendant`（每次 2 个 `inspect`）。
  在 `packages/approval` 或 pathProbe 层加「同一路径身份」短期缓存，单次读可从 45.7ms 降到个位数——那是安全边界代码，
  需要单独一轮评审。
- 冷启动首屏仍要等一次会话目录解析；标书 surface 自己那 17 个工作区的摘要读取不在主进程这一段里。
