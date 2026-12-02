# 账号抽屉收尾：平台连接按真实状态呈现 + 控件焦点环（v2，基于当前 main）

- 日期：2026-12-02
- 分支：`YueDJ/v2-shell-account`（PR #84，rebase 到 `e0b56bf`）
- 设计依据：当前 main 的 `DESIGN.md`（Tokens / 暗色主题 / Component Character / Shell / Settings）、
  `docs/superpowers/design/2026-12-01-design-notes.md` §3 / §6.1 / §6.4、画面 `2026-12-01-theme-v2.html`
- 前置：顶栏收敛、状态栏降噪、抽屉骨架、三档外观（抽屉就地切换）、审计只留 `设置 → 记录与更新 → 审计`
  都已由 main 上的 `d1444ec` / `5d25363` / `2192e8b` / `0daf56b` 落过，本 PR 不重复、不回退它们。

## 1. 改了什么

### 账号抽屉（`packages/ui/src/patterns/Shell.tsx`、`styles.css`）

三段顺序不变（本机身份 → 平台连接 → 应用设置），本轮只动前两段与一处角色样式：

1. **本机身份**：只留头像 + 姓名 + `角色 · Desktop 本机账号`。
   - 删掉「登录凭据 / 会话库（本机存储 · 未加密）/ 审计归属」三行事实表。它是常驻信任文案换了个位置，
     而且「会话库未加密」这种内部实现细节不该占抽屉主位；凭据安全那句话仍由抽屉底部说明承载。
   - 角色从 pill 改回纯次级文字：它不是状态，不该穿状态徽标的衣服。
2. **平台连接**：按现有真实数据（`rag.baseUrl` / `rag.hasApiKey`）呈现。
   - 已配置 → 徽标「已连接」、服务地址、`服务地址` / `凭据 = API Key 已配置`、次按钮「管理知识库配置」。
   - 未配置 → 徽标「未连接」、`服务地址 = 未配置`、`凭据 = API Key 未配置`、主按钮「去配置」直达知识库。
   - **不伪造个人登录 / OAuth**；没有组织 / 租户数据源，这一行不画（有数据才显示）。
   - 已连接态不放 primary（§3.1），primary 只留给「去配置」这一个下一步动作。
3. **应用设置**：保持 main 的两行结构（「外观」三段控件就地生效 + 「设置 ›」一个门），未改。

### 控件焦点（`styles.css`）

- 按钮类控件（`.ui-btn` / `.ui-icon-btn` / `.ui-account-action` / `.ui-dismiss` / `.ui-window-btn`）
  的焦点改成契约里的 **3px 环 + 1px 强调边**（`--color-controlFocusRing` + `--color-primaryText`），
  与大圆角边框区分得开，也不推挤布局。输入框与三段控件原本就是这套。

### 没有改的

- 外观三档（浅色 / 深色 / 跟随系统）、`App` 单一主题状态、设置页外观 pane 的三段控件与三张预览卡：
  一律保持 main 的实现，本 PR 没有第二份主题状态、也没有改回两档。
- 顶栏三项、状态栏运行时事实、审计只在设置里、抽屉无导出入口：main 已达成，未重复实现。

## 2. 与旧派单的分歧：实际怎么处理

旧派单要求「外观只有浅色 / 深色」「抽屉应用设置两行：外观与显示 / 系统设置」「主题只在设置页切换」。
开工后 main 合入 `5d25363` / `2192e8b` / `7184669` / `e0b56bf`，并把 `DESIGN.md` 同步成
「三档 + 抽屉内就地切换 + 只有一个设置门 + 导出只在 设置 → 审计」（`0daf56b`）。
处理方式是**以 main 为准**：定稿契约已经变化，撤销别人刚落的设计决定不在本 PR 范围内。
因此本 PR 只保留仍然有效的三项（本机身份精简、平台连接真实措辞、控件焦点环），
其余按 main。旧派单里「两行应用设置」的要求作废，由 main 的「外观控件 + 设置门」满足同样的可达性：
从抽屉一步进设置、外观在抽屉里就地可改。

## 3. 三档 + 就地切换在 1024 下的量尺（回答：会不会挤坏）

headless Chrome（CDP `Emulation.setDeviceMetricsOverride`，1024×768，浅 / 深各一次），
真实 `Shell` + 真实 `SettingsView` + 真实 token/CSS：

| 表面 | 量点 | 浅色 | 深色 |
| --- | --- | --- | --- |
| 账号抽屉 | 抽屉宽 / 抽屉 body scrollWidth↔clientWidth | 360 / 359↔359 | 360 / 359↔359 |
| 账号抽屉 | 「外观」行宽 / 三段控件宽（三格） | 325 / 148（39·39·62） | 325 / 148（39·39·62） |
| 账号抽屉 | 文档 scrollWidth↔clientWidth | 1024↔1024 | 1024↔1024 |
| 设置·外观 | 设置内容宽 / 外观行宽 | 729 / 485 | 729 / 485 |
| 设置·外观 | 三张预览卡（每张宽×高）/ 卡内溢出 | 140×122 ×3 / 无 | 140×122 ×3 / 无 |
| 设置·外观 | 文档 scrollWidth↔clientWidth | 1024↔1024 | 1024↔1024 |

结论：三档控件在 360px 抽屉里一行放得下（「跟随系统」比另两格宽，仍未换行、未溢出），
设置页的三段控件与三张预览卡在 1024 下也不产生横向滚动。截图见
`docs/superpowers/reports/shots/2026-12-02-v2-shell/drawer-*.png`、`settings-*.png`。

## 4. 验证

- `pnpm typecheck`：`packages/ui`、`apps/desktop`（两套 tsconfig）全 Done。
- `pnpm lint`：0 error（37 条既有未用变量 warning，与基线一致）。
- 受影响套件：`ui-shell-patterns` 19、`shell` 17、`shell-theme` 13、`settings-redesign` 13、
  `error-center-shell` 均通过；断言改成新的真实措辞（已连接 / 未连接 / API Key 已配置 / 去配置），
  没有删测试。
- 基线对照（CI）：main 最新 push（`46849527268`）17 failed / 311 passed；本分支（`46852487804`）
  16 failed / 312 passed。失败集合都在 ubuntu runner 上的 Windows 专用用例
  （update-service / watchdog SEA / sandbox 的 `.sparkii` glob / 本地 feed file URL），与本分支改动无关。
- 本地全量 `apps/desktop/test`：`surface-token-drift`（main 的 `935831e` 在
  `bid-writing/surface/styles.css` 写了 `border-radius: 5px`，基线即红）与 `tender-radar-surface`
  一条 5s 超时（单跑 46 passed，属并发 flake）；两项都在第二阶段 PR 里处理 / 记录。

## 5. 未做

- 个人 OAuth / 设备码、`PlatformConnectionSummary`、刷新状态与断开连接仍是 P1。
- 真机 1280 目测（本地只有 headless 量尺与截图）。
- 首页与标书项目列表在第二阶段 PR（基于本分支）里做。
