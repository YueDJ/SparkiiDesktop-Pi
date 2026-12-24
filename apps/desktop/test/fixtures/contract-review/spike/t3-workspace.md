# T3 spike：工作区重定位核对（导出 fence）

- **日期**：2026-12-24
- **前提（产品已定，不改）**：导出固定到当前会话工作区 `output/contract-review/` + APP 内文件名输入 + `validateExportFileName` 拒绝式校验 + 无原生保存对话框、不任选外部目录（spec §4.7.2 / §7.2）。
- **范围**：只核对工作区重定位/切换后导出 fence 是否仍安全；**不实现 W5 导出代码**，不新增「改存位置」承诺。
- **结论先行**：
  1. `sparkii:relocateWorkspace` 成功路径会**先复制整个旧工作区（含已存在的 `output/contract-review/**`）到新目录 → 单事务更新所有共享该路径的 session 记录 → 重绑 open session → 删除旧目录**；session 仍用原 `sessionId`，`chatSessions.workspacePath` 指向新目录（spike 实测 + 现有测试）。
  2. 现有 `workspace-file-service` 的 fence（`admit` + `verifyTarget`）在**每次操作时从 `chatSessions.get(sessionId).workspacePath` 解析当前工作区**，因此：
     - 重定位后：目标解析到新工作区，`write('output/contract-review/<file>')` 成功，`../`/绝对路径逃逸被 `DENIED`；fence 不破。
     - 工作区指针切换（`sparkii:setChatWorkspace` 语义，或直接更新 session record）后：导出写入**当前新工作区**的 `output/contract-review/`；旧工作区已有文件留在原地，不移动（与 relocation 不同）。
  3. **发现 1 个需 W5 硬性避免的坑（fence 本身不阻止，但会导致行为不一致/旧目录复活）**：`admitWorkspace` 允许 `target` 不存在（`packages/approval/src/security/workspace-admission.ts:40` 只在 `exists !== false && !isDirectory` 时拒绝），且 `workspace-file-service` 的 `write` 会 `mkdir(dirname,{recursive:true})`。如果 W5 **缓存审核开始时的工作区路径**（而不是导出时从 session record 取当前 `workspacePath`），重定位后旧目录已删，但用旧路径走 fence 仍会 `admit` 成功并**重建旧目录**写入导出文件 —— spike 实测 `staleCachedRootWrite.ok === true` 且旧根被重新创建。
     - **最小处理（不改 fence 实现、不改固定目录产品决定）**：W5 导出服务在**提交导出/构造审批提案时**用当前 `sessionId` 从 `chatSessions.get(sessionId).workspacePath` 解析目标根（绝不信任 review-start 缓存或 renderer 传入路径）；导出目标相对路径固定 `output/contract-review/<fileName>`，走现有 `workspace-file-service`（或同一 `createWorkspaceFileFence().admit/verifyTarget`）验证。审批批准**执行写盘时**再次校验当前 session workspace 与提案捕获的 canonical workspace 一致；若期间发生重定位/切换导致不一致，**fail closed + 人类可读错误（提示重新导出）**，不写旧路径、不重建旧目录。导出记录 targetPath 记录实际写入（新）路径。
  4. 重定位/切换期间进行中的导出：既有 `relocateWorkspace` 要求所有共享该工作区的 session `isIdle`（`!NOT_IDLE`，见 workspace-relocation.ts step 4）；但 `sparkii:setChatWorkspace` 会 `taskLifecycle.end` 并在 open session 上 rebind。W5 在审批执行时按上条做 canonical workspace 一致性校验即可覆盖两条路径；不要求 W5 新造锁/取消逻辑。
  5. **对产品决定的影响**：无。即使支持重定位/切换，P0 仍固定当前会话工作区 `output/contract-review/`，不加「改存位置」/目录选择 UI/原生保存框；重定位只是用户对工作区本身的操作，导出只在导出时解析当前工作区。

## 1. 代码核对（当前分支）

| 位置 | 事实 |
|---|---|
| `apps/desktop/electron/main/workspace-relocation.ts:133-334` | `relocateWorkspace` 13 步核心：校验（163）→ 双向嵌套（184）→ `admitWorkspace` + reparse/hardlink/canonical（196）→ `isIdle`（218）→ 目标空目录校验（225）→ `fs.cp(sourceDir,targetDir,{recursive:true})`（245）→ 文件数/字节对账（254）→ `updateWorkspacePathInTransaction`（271）→ open session `configure_session` 重绑（280）→ 验证旧路径无残留（296）→ 末位删源（318，失败保留双份 + `SOURCE_REMOVE_FAILED`）→ 审计（331） |
| `apps/desktop/electron/main/workspace-relocation.ts:218-223` | 共享同一 `workspacePath` 的任一 session 有 active admission/streaming（`!isIdle`）→ `NOT_IDLE`，不做主动 end 制造空闲 |
| `apps/desktop/electron/main/chat-session-store.ts:285-311` | `updateWorkspacePathInTransaction` 在一个 better-sqlite3 事务里更新**所有** `workspace_path = oldPath` 的会话行；失败整体回滚 |
| `apps/desktop/electron/main/ipc.ts:4069-4124` | `sparkii:relocateWorkspace` handler：注入 `rt.chatSessions`/security/pathProbe/audit，成功时广播 `sparkii:event:workspace-relocated`（跨窗口刷新 `activeProject.workspacePath`） |
| `apps/desktop/electron/main/ipc.ts:4007-4061` | `sparkii:setChatWorkspace`（**另一条路径**）：只改单条 session 的 `workspacePath/workspaceKind`，不搬文件、不更新共享旧路径的其他 session；会结束当前 admission 并重绑 open session |
| `apps/desktop/electron/main/security/workspace-file-service.ts:113-171` | `createWorkspaceFileFence`：`admit` 走 `admitWorkspace`（protectedRoots + canonical）；`verifyTarget` 词法段边界检查 + reparse/hard-link 检查 + canonical 仍在 root 内 |
| `apps/desktop/electron/main/security/workspace-file-service.ts:212-224` | `resolveContext` 每次操作从 `chatSessions.get(sessionId)` 取 `rec.workspacePath`（单一事实来源），不信任 renderer 路径 |
| `apps/desktop/electron/main/security/workspace-file-service.ts:291-300` | `write`：`verifyTarget(..., allowMissing=true)` → `mkdir(dirname,{recursive:true})` → 临时文件 + rename 原子替换 |
| `packages/approval/src/security/workspace-admission.ts:24-112` | `admitWorkspace` 只在 `exists !== false && !isDirectory` 时拒绝（40 行）；**根目录不存在时允许通过**（供新建工作区）——因此旧缓存路径在重定位后仍可能被 `admit` 并 `mkdir` 重建 |

## 2. 验证命令与输出

### 2.1 现有测试

```bash
# 45 passed（3 files：chat-session-store / workspace-relocation / workspace-file-service）
pnpm exec vitest run apps/desktop/test/chat-session-store.test.ts apps/desktop/test/workspace-relocation.test.ts apps/desktop/test/workspace-file-service.test.ts
# 输出：Test Files 3 passed (3) / Tests 45 passed (45)

# 1 passed | 214 skipped（P10 relocateWorkspace IPC）
pnpm exec vitest run apps/desktop/test/ipc.test.ts -t "P10 relocateWorkspace IPC"
# 输出：Test Files 1 passed (1) / Tests 1 passed | 214 skipped (215)
```

现有测试覆盖：13 步顺序、复制失败清理目标、对账失败、事务失败回滚、双份保留（EBUSY 删源失败）、共享路径多 session 单事务更新、非空闲拒绝、IPC 通道注册与 `sparkii:event:workspace-relocated` 广播。

### 2.2 temp workspace「审核后切工作区 → 导出」探针（临时 vitest，未提交）

探针在 `%TEMP%/contract-t3-*` 下创建：

- `ws-old/input/contract.docx` + `ws-old/output/contract-review/previous.docx`（模拟审核已有产物）；
- 真实 `ChatSessionStore`（sqlite）创建 `s1`、`s2` 同指向 `ws-old`；
- 调真实 `relocateWorkspace`（真实 fs + 真实 ChatSessionStore 事务 + 真实 fs probe）；
- 调真实 `createWorkspaceFileService().execute('write', {sessionId:'s1', path:'output/contract-review/export-v2.docx'})`；
- 再测试旧路径缓存场景、以及 `setChatWorkspace` 指针切换语义（`store.update(s1,{workspacePath: ws-switched})` 后写 `output/contract-review/switched.docx`）。

探针输出（`t3-summary.json`，临时文件，不提交）：

```json
{
  "afterRelocate": {
    "ok": true,
    "s1BeforeSwitch": "<temp>/ws-new",
    "s2": "<temp>/ws-new",
    "oldExists": false,
    "newInputExists": true,
    "movedPrevious": "previous-export"
  },
  "write": { "ok": true, "op": "write", "path": "output/contract-review/export-v2.docx" },
  "writeExists": true,
  "escapes": [
    ["../outside.docx", { "ok": false, "code": "DENIED", "reason": "target escaped the workspace" }],
    ["../../outside.docx", { "ok": false, "code": "DENIED", "reason": "target escaped the workspace" }],
    ["C:/Windows/outside.docx", { "ok": false, "code": "DENIED", "reason": "target escaped the workspace" }]
  ],
  "staleCachedRootWrite": { "ok": true, "op": "write", "path": "output/contract-review/x.docx" },
  "staleRecreatedOldRoot": true,
  "switchedWrite": { "ok": true, "op": "write", "path": "output/contract-review/switched.docx" },
  "switchedExists": true,
  "oldCopyKept": true
}
```

判读：

- 重定位成功：两 session 都指向 `ws-new`，旧根删除，旧 `output/contract-review/previous.docx` 随复制移到新根，内容一致；
- 导出 fence 写入 `ws-new/output/contract-review/export-v2.docx` 成功；`../outside.docx`、`../../outside.docx`、`C:/Windows/outside.docx` 全部 `DENIED target escaped the workspace`；
- **旧缓存根**（重定位后已不存在）仍被 `admitWorkspace` 放行并重建旧目录写入成功（见结论 3）——因此 W5 必须使用当前 session record 路径并在审批执行时复核；
- 指针切换到 `ws-switched` 后写 `output/contract-review/switched.docx` 落到新工作区，旧新工作区已有导出 `oldCopyKept=true` 保留不动。

## 3. 对 W5 的最小落地清单（只影响导出 fence，不改产品决定）

1. **导出目标解析**：`contractExport` 在提交时用 `chatSessions.get(sessionId).workspacePath`（Main 侧当前值）作为根，目标相对路径固定 `output/contract-review/` + `validateExportFileName(fileName)` 校验后的文件名；不读 renderer 传入路径、不用 review-start 时缓存的 workspacePath。
2. **fence**：走 `createWorkspaceFileService` / `createWorkspaceFileFence`（`admit` + `verifyTarget`，`allowMissing` 仅对 `output/contract-review/<file>` 目标；根目录本身必须已存在，建议 W5 在 admit 前检查 `workspaceRoot` 存在且为目录，避免旧缓存路径重建；若不改共享 fence，则至少保证根来自当前 session record，重定位后它一定存在）。
3. **审批执行一致性**：审批提案记录捕获的 canonical workspace（或 sessionId + workspacePath）；批准执行写盘前重新读取当前 session record；若 workspace 已变化/根不再匹配 → 返回人类可读错误（「工作区已变更，请重新导出」），不写旧路径、不重建旧目录。拒绝/过期/失败仍按既有导出面板常驻错误块 + 重试处理。
4. **不新增**：不新增目录选择/原生保存框/「改存位置」按钮；重定位/切换入口仍是现有平台能力，不在合同审核 UI 新增承诺。
