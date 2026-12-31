# 0.2.6 账号抽屉重设计独立 UI 验收报告

验收对象：`account-drawer-redesign` 分支最新本地提交 `a58549bf`（`feat(ui): redesign account drawer per UIUX spec`，未 push/PR；其后仅 `a7fd245e` 实施审核报告与本报告）。
验收依据：`C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/design-diagnostics/notes/account-drawer-redesign.md`、`account-drawer-redesign.html`、`shots-account-drawer/`，以及 `docs/design/ui/2026-12-31-account-drawer-impl-review.md`（PASS）。
验收方式：独立编写临时 Playwright + Vite harness 脚本与真实 Electron 隔离实例脚本（均不复用现有 spec 文件、不改产品代码/现有测试；临时脚本与数据目录用 `node fs.rmSync` 清理），对真实 DOM 做布局/计算样式/对比度/键盘/点击度量并补拍截图，另独立复跑全部相关测试与 typecheck/lint/build。
验收环境：Windows，Node `v26.14.0`，pnpm `9.15.9`，Electron 44，Playwright Chromium `1234`。
最终结论：**PASS**。全部验收门槛通过，未发现阻塞缺陷；有若干非阻塞视觉/契约细节观察（见 §4）。

---

## 1. 逐条门槛表

| # | 门槛 | 门槛标准 | 独立实测 | 证据 / 截图路径 |
|---|---|---|---|---|
| 1 | 文案清零与地址行精简 | 抽屉可见说明文字≈0、旧分区/旧说明/已删入口全部消失；服务地址一行 `● 平台 · host` 且完整 URL 在 `title`；「管理知识与数据」删除但设置→知识库入口仍在且可用 | **通过**。独立遍历抽屉可见文本（排除 `aria-hidden` 头像字）：live 12 行、expired 13 行、local 12 行，全部命中设计允许列表，**说明句 0 条**；20 条禁用旧文案（平台身份/本机身份/平台连接/知识与数据/遇到问题？/应用设置/由平台提供/由平台托管/知识与数据由平台管理员/导出诊断包发给支持/凭据保存在主进程/未登录。登录后知识库/模型 · 知识库/服务地址/管理知识与数据/退出后知识库与招标雷达需重新登录/来源：/默认不含对话内容和文件名/Desktop 本机账号/本机无需配置）两种引擎 × 三态 × 浅深色全部 0 命中。live 地址 `平台 · 10.0.0.12:9380`、`title="http://10.0.0.12:9380"`；长 host 场景只显示 host（`clientWidth=314 / scrollWidth=1686`，`text-overflow:ellipsis; white-space:nowrap`），`title` 含完整 `http://…:9380/api`。真实 Electron 本地态点「设置」→ 设置页 → 点「知识与数据」→ 标题与 `rag-base-url-input` 可见可用 | `packages/ui/src/patterns/Shell.tsx:173-205,628-758`；`.acceptance-out/account-drawer-independent/indep-harness-metrics.json`（stateSummary）、`indep-electron-metrics.json`；`indep-electron-local-light-1024x700.png`、`indep-longhost-light-1024x700.png`、`indep-electron-settings-knowledge-light-1024x700.png` |
| 2 | 三块布局与 360 宽、头固定/body 滚动/footer 钉底 | 身份块 / 外观+设置+反馈三行 / 钉底 footer；360 宽；800、560 高与 1024×700、1280×800 浅深色 footer 在视口内；无横向滚动/截断重叠；矮屏只有 body 滚 | **通过**。独立 harness 全矩阵（live/expired/local × light/dark × `1024x700`/`1280x800`/`1024x800`/`1280x560`/`1024x560`）+ Electron 真机矩阵实测：drawer 宽恒 360（内容 359）、头 53、ident padding `16px 16px 14px`、list padding `6px 8px`、外观行 48、设置/反馈行 44、footer 高 61、退出登录行 44。1024×700：drawer `top=48,bottom=700`、footer `639..700`；1024×800：footer `739..800`；1024×560：footer `499..560`；1280×800：drawer `top=0`、footer `739..800`；1280×560：footer `499..560`；全部 `html/body/drawer/drawer-body/account-body/ident/list/footer` `scrollWidth<=clientWidth` 且 `overflowX` 非 `auto/scroll`，无重叠。1024×360 矮屏：`.ui-account-body` `scrollHeight>clientHeight`、`scrollTop>0`，滚动前后 head/footer `getBoundingClientRect` 坐标不变，footer 仍在视口内；Elecron 真机同样通过 | `.acceptance-out/account-drawer-independent/indep-*.png`（三态×浅深色×视口共 32 张）；`indep-electron-live-light-1024x700.png`、`indep-electron-live-light-1024x560.png`、`indep-electron-live-dark-1280x800.png`、`indep-electron-expired-light-1280x800.png`、`indep-electron-local-dark-1024x700.png`；`indep-harness-metrics.json`、`indep-electron-metrics.json` |
| 3 | 反馈问题位置与行为（设置下方同形行；关抽屉并打开诊断导出对话框；对话框无横向滚动/按钮可见） | 位于设置下面、同 44px 行且非 primary；点击关抽屉并打开导出对话框；对话框无横向滚动、按钮与关闭可见可点 | **通过**。DOM 顺序 外观 → 设置 → 反馈问题 → footer，设置/反馈高度一致 44px；harness 真实点击后抽屉关闭且回调 `feedback-open` 触发（含 `settings-open`）。真实 Electron 点击「反馈问题」→ 抽屉关闭、诊断导出对话框打开；1024×700 浅色实测 modal `top=126.5,bottom=573.5,left=202,right=822 (620×447)` 在视口内，actions `588×37` 位于 `x=218..806,y=524.5..561.5`，按钮「预览/导出诊断包/取消」与 X 关闭均在视口内且无横向溢出；真实点击 X 关闭成功 | `apps/desktop/e2e/diagnostics.spec.ts`（重跑 7/7 通过）；`.acceptance-out/account-drawer-independent/indep-electron-feedback-dialog-light-1024x700.png`、`indep-electron-metrics.json`（notes.diagnosticsDialog） |
| 4 | 退出登录 footer 红色行 + 两段式原位确认 + 事件语义 | 独立分隔线下红色行；点一次出现「确定退出登录？/ 知识库与招标雷达需重新登录」+[取消][退出登录]；默认焦点取消、Esc 回退不关抽屉、Tab 不跑出、取消恢复、确认调用登出；未登录态无 footer | **通过**。computed color 实测：浅色 `rgb(185,28,28)` / 深色 `rgb(229,115,115)`，均等于 `--color-risk` 且不等于 `--color-text`；footer `padding:8px; border-top:1px`。第 1 步只渲染「退出登录」、无后果句；点击后原位替换为确认区，`aria-live=polite`、确认按钮 `aria-describedby` 指向 `#account-logout-confirm-why`；默认焦点「取消」；真实按键 Tab/Shift+Tab 在 取消⇄退出登录 间循环；Esc 回退确认态、抽屉仍开、焦点回到「退出登录」；点取消恢复且焦点回业务按钮；harness 确认后回调仅 1 次；**真实 Electron 隔离实例**点确认后走真实 IPC 登出，抽屉就地切到本机未登录态（`未登录到平台`/`本机账号`/唯一 primary `登录`，footer 消失，未被登录门顶掉）。未登录/未托管态无 footer、无退出登录。busy `退出中…` disabled 与失败 `role=alert` 行内提示由单测覆盖 | `packages/ui/src/patterns/Shell.tsx:425-484,745-790`；`indep-electron-confirm-light-1280x800.png`、`indep-electron-confirm-dark-1280x800.png`、`indep-electron-after-logout-light-1280x800.png`；`indep-harness-metrics.json`、`indep-electron-metrics.json`；`apps/desktop/test/account-drawer-redesign.test.tsx`、`account-logout-entry.test.tsx` |
| 5 | 三态与浅深色可读对比 | live 已连接 / expired 已过期+地址后缀+重新登录 / local 未登录到平台+登录 primary+无 footer；浅深色真实 computed color 可读（不能白字浅底） | **通过**。三态文案、徽标、地址、按钮与 footer 全部匹配（见下）：live `已连接`、地址 host、无登录/重登、无 primary、footer；expired `已过期`、`平台 · 10.0.0.12:9380（连接已过期）`、ghost `重新登录`（高 28）、footer、无 primary；local `未登录`、`未登录到平台`、`本机账号`、唯一 primary `登录`、无 footer/重登。对比度按真实计算颜色+有效背景混合计算：live/expired/local 除浅色 `已连接` 徽标 `4.39:1` 外最低 `5.46:1`（浅）/`5.36:1`（深）；无任何文本对比度 `<3.0`、无白字浅底/浅字白底。深色主按钮/头像 `#E8EAEE` 底 + `#0A0B0D` 字、浅色 `#16181C` 底 + `#FFFFFF` 字；本地头像 `surfaceMuted` 区分 | `indep-electron-live-dark-1280x800.png`、`indep-electron-local-dark-1024x700.png`、`indep-electron-expired-light-1280x800.png`；两份 metrics JSON 的 `contrastMin` / `contrast-*`；`packages/theme/src/sparkii.ts:37-118` |
| 6 | 键盘与可访问性 | Tab 顺序合理、按钮可聚焦可操作、抽屉 Esc 关闭、aria 标签合理 | **通过**。真实 Tab 顺序：live `关闭→浅色→深色→跟随系统→设置→反馈问题→退出登录→关闭`（循环）；expired `关闭→重新登录→浅色→深色→跟随系统→设置→反馈问题→退出登录`；local `关闭→登录→浅色→深色→跟随系统→设置→反馈问题→关闭`。普通态 Esc 关闭抽屉且焦点回到顶栏「账号」触发按钮（harness + Electron 均验证）；确认态 Esc 仅回退（见 #4）。a11y：dialog `aria-label=账号`、身份/入口 section `aria-label`、radiogroup `aria-label=外观`、关闭按钮 `aria-label=关闭`，抽屉内所有按钮均有可访问名称；确认问题 `aria-live=polite`、确认按钮 `aria-describedby` 指向存在元素；键盘聚焦可见焦点环（如关闭按钮 computed `box-shadow: rgba(37,99,235,0.45) 0 0 0 3px`、`border-color: rgb(37,99,235)`）。真实 Electron 点「浅色/深色」radio 后 `html.dark` 与 `aria-checked` 均同步变化 | `indep-harness-metrics.json`（notes.focusChecks / assertions）、`indep-electron-metrics.json`；`packages/ui/src/primitives/useFocusScope.ts`、`packages/ui/src/styles.css:8-13` |
| 7 | 视觉/UX 自查与 mockup 对照 | 无啰嗦/拥挤/对齐不齐/字号层级差/冗余说明；关键间距/层级/圆角/颜色 token 与 mockup 一致；相关设置/反馈入口未坏 | **通过（含非阻塞视觉细节观察）**。核对设计稿 `account-drawer-redesign.html` 与 `shots-account-drawer/`、并独立查看 59 张新截图：三块结构、头像 36/r10、名称 15/600、次行 12 muted、地址 11.5 mono + 6px 点、list `6px 8px`、行 44/r10/13px、外观行 48、footer `8px` + 1px 分隔 + 44px 红色行、确认区右对齐按钮、抽屉 `--color-surfaceElevated`（浅 `#FFFFFF`/深 `#191A1D`）均一致；抽屉内无说明句、无拥挤/截断/横向溢出。设置入口与反馈入口均真实可用；诊断相关布局/Electron 套件复跑全绿。非阻塞细节见 §4 | `.acceptance-out/account-drawer-independent/` 全部 `indep-*.png`；`docs/design/ui/2026-12-31-account-drawer-impl-review.md` |
| 8 | 独立重跑 account-drawer 相关 Vitest/布局/真实 Electron、diagnostics、既有 shell/settings/登出 | 全部通过 | **通过**。见 §2：定向 Vitest 10 文件 126 通过、补充 settings/platform 4 文件 52 通过；diagnostics Vitest 15 文件 87 通过（1 例并行负载下 5s 超时，单独重跑该文件 6/6 通过）；Playwright account-drawer layout 5/5、Electron 1/1；diagnostics layout+spec 14/14、Electron 1/1 | §2 命令与结果；`.acceptance-out/account-drawer-independent/rerun/`（复跑产物） |
| 9 | 工具链 typecheck / lint / build:renderer / build:main | 全部成功 | **通过**：`pnpm typecheck` exit 0；`pnpm lint` exit 0（0 errors / 136 既有 unused-vars warning）；`pnpm build:renderer` exit 0（含 `check-renderer-bundle OK`）；`pnpm build:main` exit 0。构建改写的 4 个 tracked 产物（3 个 native exe + `agent-surface-bindings.ts`）已 `git checkout --` 还原 | §2.3 |
| 10 | 新增测试可证伪性 | 断言须为真实 DOM 度量/真实键盘点击/状态变化，改坏应失败 | **通过**。现有新增/修改测试均为真实 `getBoundingClientRect`/`clientWidth/scrollWidth/clientHeight/scrollHeight`、真实 `page.keyboard.press`、真实 `.click()`、computed color 对比 token、forbidden 文案 `toHaveCount(0)`/`not.toContain`；独立注入回退样式验证同组谓词会失败（footer 底 `560→961`、`.ui-account-body` `scrollWidth 359→520`、logout color `--color-risk→#FFFFFF`），见 §3 | `apps/desktop/e2e/account-drawer-layout.spec.ts`、`account-drawer-electron.spec.ts`、`apps/desktop/test/account-drawer-redesign.test.tsx`；`indep-harness-metrics.json`（notes.falsifiability） |
| 11 | 不改产品代码/测试、不碰 owner 数据、清理临时目录、隔离 Electron | 无产品/测试改动；临时脚本/数据清理；Electron 隔离 userData/data/documents 与独立 PID | **通过**。独立 Electron 使用独立进程 PID（本次 `24824`）与临时 root（`%TEMP%\sparkii-account-electron-indep-*`），`--user-data-dir` 与 `SPARKII_DATA_DIR`/`SPARKII_USER_DATA_DIR`/`SPARKII_E2E_DOCUMENTS_DIR` 均指向临时目录，`app.getPath('userData')` 实测等于临时 user-data；未触碰 owner 真实数据/runtime。临时脚本目录、Electron 临时 root 与 `apps/desktop/test-results` 均已用 `node fs.rmSync` 清理（复查无残留）；提交仅含本报告 | `indep-electron-metrics.json`（notes.isolation）、本次 git commit |

---

## 2. 独立复跑命令与结果

### 2.1 Vitest（仓库根目录）

| 命令 | 结果 |
|---|---|
| `pnpm exec vitest run apps/desktop/test/account-drawer-redesign.test.tsx apps/desktop/test/account-logout-entry.test.tsx apps/desktop/test/b03-managed-entries.test.tsx apps/desktop/test/diagnostics-ui.test.tsx apps/desktop/test/shell.test.tsx apps/desktop/test/ui-shell-patterns.test.tsx apps/desktop/test/shell-theme.test.tsx apps/desktop/test/settings-view.test.tsx apps/desktop/test/settings-account-pane.test.tsx apps/desktop/test/settings-redesign.test.tsx` | **10 files / 126 tests passed (32.67s)** |
| `pnpm exec vitest run apps/desktop/test/settings-knowledge-pane.test.tsx apps/desktop/test/platform-section.test.tsx apps/desktop/test/platform-llm-feedback.test.tsx apps/desktop/test/settings.test.tsx` | **4 files / 52 tests passed (17.76s)** |
| `pnpm exec vitest run apps/desktop/test/diagnostics apps/desktop/test/diagnostics-export-dialog.test.tsx apps/desktop/test/diagnostics-ui.test.tsx apps/desktop/test/tender-radar-preflight-diagnostics.test.ts` | 首轮 14/15 文件、86/87 tests 通过：`diagnostics-export-service.test.ts > cancel keeps token unused…` 5s 超时（并行负载，11.6s）；**单独重跑该文件 6/6 passed (4.69s)** |

### 2.2 Playwright E2E（`apps/desktop` 下）

| 命令 | 结果 |
|---|---|
| `pnpm exec playwright test e2e/account-drawer-layout.spec.ts --reporter=line` | **5 passed (35.3s)** |
| `pnpm exec playwright test e2e/account-drawer-electron.spec.ts --reporter=line` | **1 passed (11.8s)** |
| `pnpm exec playwright test e2e/diagnostics-ui-layout.spec.ts e2e/diagnostics.spec.ts --reporter=line` | **14 passed (1.1m)** |
| `pnpm exec playwright test e2e/diagnostics-ui-electron.spec.ts --reporter=line` | **1 passed (1.2m)** |

### 2.3 工具链

| 命令 | 结果 |
|---|---|
| `pnpm typecheck`（根目录） | exit 0（10 workspace projects） |
| `pnpm lint`（根目录） | exit 0，0 errors / 136 warnings（均为既有 unused-vars warning） |
| `cd apps/desktop && pnpm build:renderer` | exit 0；`[check-renderer-bundle] OK: no Node-only markers in renderer assets` |
| `cd apps/desktop && pnpm build:main` | exit 0；`dist-electron/main/index.js`、preload、worker、runtime 生成成功 |

### 2.4 独立脚本结果（不复用现有 spec）

- 独立 Playwright/Vite harness：**1250/1250 断言通过**；覆盖 3 态 × 2 主题 × 5 视口布局矩阵、360 高仅 body 滚动、文案清单/禁用句、设计 token/尺寸/computed color、对比度、键盘顺序与焦点环、两段确认/Esc/Tab/取消/确认、设置/反馈行点击、长 host 省略、回退注入可证伪性。结果：`.acceptance-out/account-drawer-independent/indep-harness-metrics.json`；截图 32 张 `indep-{live,expired,local}-{light,dark}-*` 等。
- 独立真实 Electron 隔离脚本：**1516/1516 断言通过**；覆盖真实本地/托管/过期三态（状态经真实 `platform-status` 事件）、真实主题 radio 切换、视口/浅深色矩阵、真实键盘 Tab/Esc/确认陷阱、设置→知识与数据可用、反馈→诊断导出对话框布局、真实确认后隔离 IPC 登出就地切本地无登录门。结果：`.acceptance-out/account-drawer-independent/indep-electron-metrics.json`；截图 27 张 `indep-electron-*.png`。

---

## 3. 新增测试可证伪性核对

1. **真实 DOM 几何**：`account-drawer-layout.spec.ts:149-246` 对 html/body/drawer/drawer-body/account-body/ident/list/footer 逐个 `scrollWidth<=clientWidth`、`overflowX` 非滚动容器、drawer 宽 359–361、footer/head/logout 视口边界、footer 在 head 下方；`account-drawer-electron.spec.ts` 在真实 Electron 中重复同类断言。
2. **真实交互/键盘**：两套 E2E 都用 `page.keyboard.press('Tab'/'Shift+Tab'/'Escape')` 与真实 `.click()`，断言 activeElement 文本、抽屉开闭、回调数组（`__harnessClicks`）及状态切换；单测 `account-drawer-redesign.test.tsx`、`account-logout-entry.test.tsx` 验证确认前不调 host 登出、确认后仅 1 次、失败 `role=alert`、busy `退出中…` disabled、App 接线 `{ clearManaged: true }`。
3. **真实计算样式/文案否证**：dark/light logout 颜色解析 `--color-risk` 后与 computed `color` 比较并断言 `!= --color-text`；forbidden 列表与 `platform-managed-note`/`account-feedback-section`/`platform-logout-note` 初始 `toHaveCount(0)`/`queryBy… null` 是“不存在”断言；长 host 断言 `scrollWidth>clientWidth` + ellipsis + title 完整 URL。
4. **独立变异验证**：在已渲染页面（1024×560 浅色 live）注入回退样式，不修改仓库文件：
   - `.ui-account-foot{position:fixed;top:900px}` → footer 底 `560 → 961`（视口内谓词会失败）；
   - `.ui-account-list{min-width:520px}` → `.ui-account-body` `clientWidth=359 / scrollWidth=520`（无横向溢出谓词会失败）；
   - `.ui-account-logout{color:#FFFFFF}` → computed color 从 `rgb(185,28,28)` 变 `rgb(255,255,255)`（risk token 谓词会失败）。
5. **覆盖边界（非阻塞）**：真实 Electron 仓库测试用 `classList.toggle('dark')` 模拟主题（本次独立 Electron 脚本用真实主题 radio 点击补强）；登录/重新登录点击仅单测验证回调（真实点击会打开登录门/网络）；三态矩阵聚焦设计要求的 live/expired/local，未覆盖 degraded/revoked 枚举；仓库 Electron 测试未完成一次成功登出（本次独立 Electron 脚本在隔离实例中已完成真实确认登出并验证就地切换）。

---

## 4. 非阻塞观察与建议（不改变 PASS 结论）

1. **状态徽标缺 mockup 小圆点**：mockup `.state::before` 有 6px 圆点，实现 `.ui-account-state` 只有文字+底色（设计稿 §4/§6 CSS 未强制）；可读性与层级不受影响。
2. **抽屉头高度 53px vs 设计/mockup 56px**：公共 `.ui-drawer-head` 为 `padding:12px` + 28px 关闭按钮 + 1px 底边 = 53px（`packages/ui/src/styles.css:111`）；整体对齐与 footer 位置正常，560 高实测 footer `499..560` 与设计 `498..559` 仅差 1px。
3. **字重细节**：mockup `.state`/`.logout` 为 550 字重，实现继承 400；mockup 的 `.ui-account-state` 边框为 `--line-strong`（14% alpha），实现用 `--color-border`（8% alpha）。观感清晰度略低但无功能/可读性问题。
4. **浅色「已连接」徽标对比度 4.39:1**：`#15803D` 文字 on `rgba(21,128,61,.10)` 合成底 `#E8F2EC`，11.5px/400 字重，略低于 WCAG AA 4.5:1；与 mockup 同色同 token，清晰可读、非白字浅底。若追求严格 AA，可改用 `--color-okInk`（`#126B33`）或 600 字重。
5. **本地态名字缺 `platform-identity-name` testid**：设计 §4.1/§6 把该 testid 列为保留项，实现只在托管态挂载（本地态沿用旧结构，现有测试也断言其不存在）；无功能/可访问性影响（`account-logout-entry.test.tsx` 明确断言本地无该 testid）。
6. **掩码格式与设计示例不同**：设计示例 `che****@yuyuexs.com`，实现沿用既有 `maskAccountEmail` 保留前 2 位 → `ch***@yuyuexs.com`（隐私更保守，既有测试已按此断言），不属本次回归。
7. **托管态设置→知识库**：托管（`managed: true`）时既有契约在设置页隐藏本机「知识与数据」页并显示平台托管说明（`apps/desktop/src/shell/SettingsView.tsx:636-640,727`）；旧抽屉「管理知识与数据」按钮本就只对非托管安装有意义，本次独立 Electron 在本地态验证设置→知识与数据入口存在且可用。
8. **诊断套件 `diagnostics-export-service.test.ts` 偶发超时**：并行负载下该用例 5s 默认超时（11.6s 失败），单独/复跑 6/6 通过，与 UI 无关（上一轮独立验收也出现过同一现象）。

---

## 5. 最终结论

**PASS**。在 `a58549bf` 上，账号抽屉已按 UIUX 设计稿完成重设计：抽屉内解释性说明清零、三块结构（身份/入口/钉底 footer）与 360 宽/560 高钉底、反馈问题位于设置下方并真实打开诊断导出对话框、红色退出登录两段原位确认（默认取消焦点、Tab 陷阱、Esc 回退、取消恢复、确认登出、未登录无 footer）、三态/浅深色可读对比、键盘/a11y 与设计 token 尺寸均经独立 harness（1250 断言）与真实 Electron 隔离实例（1516 断言）实测通过；既有 shell/settings/账号登出与 diagnostics 套件、typecheck/lint/build 全部通过；新增测试基于真实 DOM 度量/键盘/点击且可证伪。未修改产品代码或现有测试，仅新增本报告并本地 commit（未 push/PR），临时脚本与隔离数据已清理。
