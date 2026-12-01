# 壳层收敛 + 账号抽屉 + 设置·外观

- 日期：2026-12-01
- 分支：`YueDJ/shell-account`
- 基线：`0d54f74`（`git fetch` 后 `git merge-base --is-ancestor 0d54f74 HEAD` 通过）
- 实现提交：`d1444ec` `feat(shell): converge topbar and wire account drawer to real settings`
- 设计依据：`docs/superpowers/design/2026-12-01-design-notes.md` §3 / §6.1 / §6.3–6.4 / §7 P0 / §8；画面 `2026-12-01-theme-v2.html`

## 1. 改了什么

### 顶栏（`packages/ui/src/patterns/Shell.tsx`、`styles.css`）

- 只保留三个入口：审批（带角标）→ 通知（铃铛 + 未读数）→ 账号头像；账号在通知右侧、窗口控制区左侧。
- 移除顶栏的设置齿轮与深色/浅色切换；设置路径改为账号抽屉与设置页，旧位置不留死按钮。
- 左侧品牌与当前标题保留；`.ui-topbar-left` 改为可收缩（`flex: 1 1 auto; min-width: 0`），标题单行省略，1280 / 1024 下三个入口不挤压标题。
- 通知入口的可访问名从「报错中心」改为「通知」（抽屉标题仍是「报错中心」）。

### 状态栏（`packages/ui/src/patterns/StatusBar.tsx`）

- `statusText` 为空时不再渲染占位文本；没有「数据未离开此设备」这类常驻信任文案。
- 运行时事实保留：`运行 x/4 · y 排队`、文档解析忙碌；宿主传入非空 `statusText`（异常诊断）时才追加那一行。

### 账号抽屉（360px，`Drawer size="sm"`）

- **本机身份**：使用真实 `userName` / `userRole`（App 从 `Subject` 读取），副标题标为「Desktop 本机账号」。
- 删除静态「本机 · 已加密」；改成真实分项：登录凭据在系统 Keyring、会话库本机存储且**未加密**、审计归属本机账号。
- **平台连接**：读取现有知识库设置里的 `rag.baseUrl` 与 `rag.hasApiKey`（渲染进程只拿布尔状态，不接触 Key 原文）。显示「已配置 API Key / 未配置 API Key」与地址；主按钮「管理知识库配置」跳设置的知识库分组。不伪造个人登录、不做断开、不做 OAuth。
- **应用设置**：「外观与显示」→ 设置的外观分组；「系统设置」→ 设置页默认分组。
- **死按钮**：「导出审计记录」接到 App 现有审计导出（`queryAudit` → 同一个 `exportAudit` 下载动作）；「修改密码」没有后端，已移除。
- 1024 宽度下（`max-width: 1100px`）账号抽屉与其遮罩从 48px 顶栏下方展开，窗口控制区保持可点；1280 仍按设计覆盖整个窗口。

### 设置·外观（`SettingsAppearancePane.tsx`、`theme.ts`）

- 主题三档：浅色 / 深色 / 跟随系统。
- `sparkii-theme` 存储值新增 `system`，沿用原有键名与读取路径。
- `system` 监听 `matchMedia('(prefers-color-scheme: dark)')` 的 `change`，系统切换时即时更新 `dark` class；切回显式浅色/深色时移除监听。
- `initTheme()` 返回三档选择并在 `system` 启动时恢复监听；`resolveTheme()` 负责把选择折算成实际外观。

### 字号真源

- `packages/theme/src/sparkii.ts` 的 `size-xs` 在基线 `0d54f74` 已是 `11.5px`（`d17daa2` 引入），本轮无需改动；`packages/theme/test/sparkii.test.ts` 已按 `11.5px` 断言并通过。

## 2. 判定口径

- 顶栏只剩「审批 / 通知 / 账号」：jsdom 内按 `.ui-topbar` 作用域断言三个入口存在、`设置` 与 `深色/浅色` 不存在，且账号按钮排在「最小化」之前。
- 状态栏：空 `statusText` 不渲染 `.ui-statusbar-text`、不出现「数据未离开」；非空异常文本仍显示；运行/排队与文档解析事实保留。
- 抽屉分区与真实文案：断言「本机身份 / 平台连接 / 应用设置」、真实用户名与角色、`系统 Keyring`、会话库 `未加密`、`已配置 API Key` 与地址；未配置时显示 `未配置 API Key`，且不出现「登录 SparkiiRAG」。
- 死按钮：`修改密码` 查询为空；`导出审计记录` 点击触发宿主回调；三个入口分别带 `knowledge` / `appearance` / 无参数打开设置。
- 主题：存储默认 `light`，接受 `system`；`setTheme('system')` 持久化并即时跟随系统变化；切到 `light` 后系统变化不再影响页面，监听数归零；外观面板提供三个菜单项。
- 1024 抽屉：账号打开时壳层带 `ui-shell--account-open`，CSS 在 `max-width: 1100px` 把抽屉与遮罩下移到顶栏下方。
- 所有新增颜色只用 `var(--color-*)`，没有第二套 `.dark` 覆盖。

## 3. 验证

- `pnpm -r --if-present run typecheck`：全绿（`packages/ui`、`apps/desktop` 的两套 tsconfig）。
- 指定套件（每次最多两个）：
  - `shell-theme`：7 passed
  - `ui-shell-patterns`：14 passed
  - `app-general` + `approval-shell`：35 passed
  - `packages/theme/test`：16 passed
  - 受影响的 `shell` + `error-center-shell`：18 passed
- 全量 `pnpm vitest run`：3466 passed / 17 skipped；不同轮次出现 3–6 个与本轮改动无关的失败（`agent-host` 的 Pi runtime pool / sdk host tools、`bid-writing-material-import` 的 docx、`knowledge-isolation`、`update-watchdog`、`windows-sandbox-spike`、`memory-truth-probe-daemon`），失败集合每轮变化，集中在进程/文件系统时序与环境依赖，未触及本分支修改文件。
- 未启动 Electron / dev server。

## 4. 未做项与真机待验

未做（按任务边界）：

- 真 OAuth / 设备码、`PlatformConnectionSummary`、`AgentHomeSummary`。
- 个人登录五态里的「连接中 / 已连接 / 过期 / 失败」、断开连接、刷新状态。
- 「修改密码」后端与入口。
- 首页与标书列表的改动。

真机待验：

- 1280 与 1024 实窗下顶栏标题省略而不挤压三个入口；账号抽屉在 1024 不遮挡最小化 / 最大化 / 关闭。
- 选择「跟随系统」后切换 Windows 浅色/深色，应用即时变化；重启应用后仍保持「跟随系统」。
- 账号抽屉里的 SparkiiRAG 地址与 Key 状态与「系统设置 → 知识库」保存结果一致（本轮只在启动时读一次；若保存后抽屉仍显示旧状态，重启或再次进入即可刷新，后续可加打开抽屉时重读）。
- 「导出审计记录」在 Electron 里触发真实 JSONL 下载（jsdom 只验证回调接线）。

已知取舍：原型抽屉里的「修改密码」与已连接账号详情属于 P1，本轮按 §8 决策 1 与任务要求移除 / 不伪造。
