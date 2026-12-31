# 0.2.6 诊断导出 UI 修复独立验收报告

验收对象：`fix-diagnostics-ui` 分支最新本地提交 `79c46245`（含 UI 根因修复 `f2ab9e18` + 全局模态框 B1 修复，未 push/PR）。
验收依据：owner 报告的两个诊断导出对话框 UI 问题 + `2026-12-31-0-2-6-ui-fix-review-r2.md`。
验收方式：不改产品代码/现有测试；独立编写临时 Playwright + Vite harness 脚本与真实 Electron 隔离实例脚本（临时目录运行、`node fs.rmSync` 清理），独立复跑全部相关测试并检查/补拍截图。
验收环境：Windows，Node `v26.14.0`，pnpm `9.15.9`，Electron 44，Playwright Chromium 1234。
最终结论：**PASS**。全部门槛通过，未发现阻塞问题；独立证据（2899 项 harness 断言 + 1082 项真实 Electron 断言 + 复跑套件）全部通过。

---

## 1. 逐条门槛表

| # | 门槛 | 门槛标准 | 独立实测 | 证据 | 截图（`.acceptance-out/ui-fix-0-2-6/`） |
|---|---|---|---|---|---|
| 1 | 诊断对话框无横向滚动（4 视口 × 浅/深色；0/1/5/20 会话及滚动到底勾选） | `documentElement`/`body`/modal/body/dialog/scroll/actions/picker `scrollWidth <= clientWidth`，不暴露横向滚动条 | **通过**：G1 断言 2402/2402。1024×700 浅色 5 勾选：dialog `588/588`、actions `588/588`、modal `620×668` 在 `1024×700` 内；20 个会话、滚动到底后第 20 项可勾选、勾选数=1；勾选 5 项时第 6 项 disabled | `independent/harness-metrics.json`（G1）、`apps/desktop/src/styles.css:741-767`、`packages/ui/src/styles.css:121-131` | `independent/indep-dialog-{0selected,1selected,5selected,20th-selected}-*.png` |
| 2 | 对话框完整在视口内、不撑满屏；关闭按钮与底部操作按钮始终可见且可点击（含真实点击导出/取消/关闭） | modal rect 在视口内且 ≤ 视口-31px；close/actions 每个按钮在视口内、命中测试可达、可点击后状态真实变化 | **通过**：harness 与真实 Electron 全部通过。Electron 1024×700 浅色 0/1/5/20 勾选态 modal `top=16,bottom=684`（高 668）、actions `635..672`、close 命中测试 true；真实点击「预览」「取消」「关闭」「导出诊断包」「在文件夹中显示」「再导一份」均生效 | `independent/electron-metrics.json`（G6：`dialog-initial/0selected/1selected/5selected/20th/result`） | `independent/indep-electron-dialog-{0selected,1selected,5selected,preview,result}-*.png` |
| 3 | 会话列表有界且内部可纵向滚动（能滚到下一项） | picker `overflowY:auto/scroll`、`scrollHeight > clientHeight`、`scrollTop>0`、最后一项在 picker 内可见，滚动后可勾选 | **通过**：picker `scrollHeight=504 > clientHeight=218`，滚动到底 `scrollTop>0` 且最后一项可见；harness 全视口/主题 + Electron 4 组合均验证第 20 项可滚动勾选；6 项在 5 上限时 disabled | `independent/harness-metrics.json` G1 `picker internally scrollable`、`independent/electron-metrics.json` G6 `dialog-20th` | `independent/indep-dialog-20th-selected-1024x700-light.png`、`independent/indep-electron-dialog-5selected-*` |
| 4 | 诊断导出错误态/成功态/预览态同样有界且可操作 | 三种状态下无横向溢出、长编号/错误/路径换行或内部滚动、底部按钮/关闭在视口内可点 | **通过**：G2 184/184；长失败（`DIAG_UNBROKEN_CODE_…`、连续中文/`x`）在内部滚动区可达并换行；长结果路径/编号（`very-long-folder-name`、120 位 `b`）`scrollWidth<=clientWidth`；Electron 真实导出成功结果（`indep-electron-dialog-result-*`）路径换行、三个按钮在视口内并真实点击关闭；预览态在滚动到底后位于滚动区视口内且无溢出 | `independent/harness-metrics.json` G2、`independent/electron-metrics.json` G6 `dialog-preview/result` | `independent/indep-dialog-failure-*.png`、`indep-dialog-result*.png`、`indep-dialog-preview-*.png`、`indep-electron-dialog-result-*.png` |
| 5 | UpdateDialog 长 release-note URL/hash 在 1024×700 浅/深色无横向裁剪；body 非 hidden、可换行/可滚动、文本可读、按钮视口内可点 | body `overflow-x` 非 `hidden`（`auto/scroll`）；document/body/notes/summary/highlights/actions `scrollWidth<=clientWidth`；body 可纵向滚动；滚动到底最后 hl 可见；sticky actions 仍在视口内；对比度 ≥ 4.5；真实点击按钮 | **通过**：G3 186/186。1024×700 浅色：`.ui-modal-body overflowX=auto`，body `scrollHeight=1329 > clientHeight=615`，滚到底 `scrollTop=714`、最后 hl 可见、actions 仍在视口内；长 URL（60×`verylongsegment`）、220 位 `f` 哈希、长路径均在 480px modal 内换行；summary/highlight 对比度 `7.65`；真实点击「立即下载」「稍后提醒」触发 `update-download`/`update-defer`/`update-close`，X 关闭也触发 `update-close`；1280×800 浅/深色同样通过 | `independent/harness-metrics.json` G3；`packages/ui/src/styles.css:121`；`apps/desktop/src/styles.css:147,157` | `independent/indep-update-top-*.png`、`indep-update-bottom-*.png`（含 1024/1280 × 浅/深色） |
| 6 | 全局模态框/抽屉其它行为未退化（设置、错误中心、账号抽屉等） | 其它 modal/drawer 无横向溢出、按钮可点、内容可达；诊断作用域仍无横向滚动 | **通过**：`.ui-drawer-body,.ui-modal-body` 已恢复 `overflow:auto`（`packages/ui/src/styles.css:121`），诊断仍由高特异性 `.ui-modal--diagnostics .ui-modal-body { overflow:hidden }`（`apps/desktop/src/styles.css:742`）约束；1920/1366 视口矩阵、设置更新说明/最近导出历史、ErrorCenter 通知抽屉、账号抽屉（Electron 4 组合）全部通过 | `independent/harness-metrics.json` G3/G4、`independent/electron-metrics.json` G6 | `independent/indep-settings-update-*.png`、`indep-settings-history-*.png`、`indep-error-center-*.png`、`indep-electron-account-drawer-*.png`、`indep-electron-error-center-*.png`、`indep-electron-settings-history-*.png` |
| 7 | 新增 Playwright 布局测试与真实 Electron 布局测试真实可证伪（否认真实 DOM 宽度/滚动/按钮点击） | 断言必须为真实 DOM 度量/真实点击/状态变化，且改坏布局时能失败 | **通过**：见 §3。`diagnostics-ui-layout.spec.ts:130-171,205-210,339-346,414-433,445-456` 与 `diagnostics-ui-electron.spec.ts:147-166,255-262,301-321,352-357` 均为 `getBoundingClientRect`/`clientWidth/scrollWidth/scrollHeight`/`scrollTop`/`elementFromPoint` 类真实度量 + 真实 `.click()` + 状态断言；独立注入回退样式后同一组谓词按预期失败：B1 模拟（body `overflow-x:hidden` + nowrap）body `scrollWidth=9234 > clientWidth=480`；原 bug 模拟（min-width 900 + 无界 modal/picker）modal `top=-120.5/bottom=820.5` 越出 700 视口、actions `right=1118 > 1024`、dialog `scrollWidth=900 > body clientWidth=620`、picker `scrollHeight=clientHeight=504` 不再滚动 | `independent/harness-metrics.json`（G1/G3 falsifiability）；`apps/desktop/e2e/diagnostics-ui-layout.spec.ts`；`apps/desktop/e2e/diagnostics-ui-electron.spec.ts` | — |
| 8 | 独立重跑新增测试与 diagnostics 套件 | 全部通过 | **通过**：layout `7 passed (26.4s)`；Electron `1 passed (1.2m)`；`diagnostics.spec.ts` `7 passed (26.8s)`；diagnostics Vitest 3 文件 `22 passed`；扩展 diagnostics/error/update/settings Vitest `111 passed`（18 文件），settings `40 passed` | 见 §4 命令与日志 | 测试自动写入的原有截图 + `independent/` 自拍截图 |
| 9 | 截图证据确覆盖要求状态，并独立补拍关键图 | 覆盖 4 视口 × 浅深色、0/1/5/20 会话、预览/失败/成功、UpdateDialog 顶/底、错误中心/通知、设置更新/历史、账号抽屉 | **通过**：检查 `.acceptance-out/ui-fix-0-2-6/` 现有 38 张截图（矩阵 4 视口 × 浅深色、preview/failure/result、update 顶/底、settings/error/electron 等），并用独立脚本补拍 85 张至 `independent/`，补足原证据缺口（0/1/20 勾选、1280×800 浅深色 Electron 账号抽屉/错误中心/历史/结果、UpdateDialog 1280、错误提示 1280 等） | `independent/` 全部 PNG + 原目录 PNG | 见上各行 |
| 10 | 0.2.6 其它新 UI 抽查（ErrorNotice、账号抽屉反馈区块、错误中心导出、设置最近导出/更新说明） | 1024×700 与 1280×800 浅/深色无溢出、按钮可点、文本可读 | **通过**：ErrorNotice 36/36（长消息内部滚动 `scrollHeight>clientHeight`、`scrollWidth<=clientWidth`、5 个按钮在视口内且命中可点、4 动作真实点击、浅色对比度 `5.11`、深色 `5.7`）；ErrorCenter 44/44（抽屉/中心/行无横向溢出，滚动到底导出全部+单条均真实点击）；设置更新 32/32（长 URL 换行、`overflow-wrap:anywhere`）；设置历史 12/12（5 行长问题/错误码 `row scrollWidth<=clientWidth` 且不越出 surface）；Electron 账号抽屉 4 组合反馈区块在视口内可点开对话框 | `independent/harness-metrics.json` G4、`independent/electron-metrics.json` G6 | `independent/indep-error-notice-*.png`、`indep-error-center-*.png`、`indep-settings-update-*.png`、`indep-settings-history-*.png`、`indep-electron-account-drawer-*.png` |
| 11 | 工具链：typecheck + lint + build:renderer + build:main | 全部成功 | **通过**：`pnpm typecheck` exit 0；`pnpm lint` exit 0（0 errors，136 条既有 warning）；`pnpm build:renderer` exit 0（含 `check-renderer-bundle OK`）；`pnpm build:main` exit 0。构建改写的 `apps/desktop/src/platform/agent-surface-bindings.ts` 与 3 个 native 二进制已 `git checkout --` 还原，工作树只保留本报告 | §4 命令 | — |
| 12 | 不改产品代码/现有测试；临时数据清理；Electron 隔离 | 无产品/测试改动；临时目录 `node fs.rmSync` 清理；Electron 使用临时 `--user-data-dir`/`SPARKII_DATA_DIR` 等 | **通过**：临时脚本/数据位于 `%TEMP%\sparkii-ui-indep-FuFNLM`，运行后用 `node fs.rmSync(..., {recursive:true,force:true})` 清理；Electron 仅用临时 root 的 data/user-data/documents，退出关闭 app 并 rmSync；未触碰 owner 真实数据/runtime；提交前工作树干净（仅新增本报告） | 本次提交 `git show --stat` | — |

---

## 2. 独立验收方法与关键测量

### 2.1 独立 Playwright/Vite harness 验证

在临时目录编写独立脚本（不复用现有 spec 文件），启动 Vite（root=`apps/desktop`，MPA `e2e/ui-layout-harness.html`，真实组件 + 真实全局 CSS），用 Playwright Chromium 逐场景测量：

- 视口矩阵：`1024×700`、`1280×800`、`1366×768`、`1920×1080` × `light/dark`。
- 每状态测量 `documentElement/body/modal/modalBody/dialog/scroll/actions/picker` 的 `getBoundingClientRect`、`clientWidth/scrollWidth/clientHeight/scrollHeight/scrollTop/overflowX/Y`；对每个可见按钮（footer 三个按钮 + X 关闭）做中心点 `document.elementFromPoint` 命中测试（防止被遮挡），并执行真实点击确认状态变化（对话框卸载 / 预览出现 / 校验错误出现 / 导出成功）。
- 会话状态：初始 0 勾选；开启会话后 0/1/5 勾选；20 个选项；滚动到底勾选第 20 项；勾选 5 项后第 6 项 disabled；0 勾选点导出出现「请选择 1–5 个会话」校验错误且布局不破。
- 结果：`2899/2899` 断言通过（G1 2402、G2 184、G3 186、G4 124 = error-notice 36 + error-center 44 + settings-update 32 + settings-history 12；falsifiability 2；runtime 1）。

关键数值（1024×700 浅色）：
- 诊断对话框 5 勾选：modal `top=16 bottom=684 left=202 right=822 (620×668)`；dialog `scrollWidth=588 clientWidth=588`；actions `top=635 bottom=672 left=218 right=806 (588×37)`；close `28×28` 命中 true；picker `scrollHeight=504 clientHeight=218`。
- 诊断对话框 0 勾选 + 校验错误：同上无溢出、按钮命中可点。
- 长失败/长结果：`documentElement/body/dialog/scroll/actions` 全部 `scrollWidth<=clientWidth`；失败文本在内部滚动区可滚到底；成功结果长路径换行。
- 更新对话框：body `overflowX=auto`；`scrollHeight=1329 > clientHeight=615`；滚到底 `scrollTop=714`、最后 highlight 可见、sticky actions 在视口内；summary/highlight 对比度 `7.65`。
- ErrorNotice：长消息内部滚动、无横向溢出；5 按钮命中可点；浅色对比度 `5.11`、深色 `5.70`。
- 设置更新/历史、ErrorCenter：全部无横向溢出，按钮真实点击。

### 2.2 独立真实 Electron 隔离实例验证

独立脚本启动 `apps/desktop` 真实 Electron（隔离临时 root：`--user-data-dir=<tmp>/user-data`、`SPARKII_DATA_DIR=<tmp>/data`、`SPARKII_USER_DATA_DIR`、`SPARKII_E2E_DOCUMENTS_DIR`，`SPARKII_AUDIT_RETENTION=off`），创建 20 个会话与 10 条长错误记录（含长问题编号/长错误码）。

- 1024×700 与 1280×800 × light/dark：
  - 账号抽屉 -> 反馈问题区块：抽屉/section/按钮在视口内、无横向溢出、按钮命中可点，截图并点击打开诊断对话框。
  - 诊断对话框：0 勾选（含 picker）、1 勾选、5 勾选、滚动到底勾选第 20 项、预览态（真实 `diagnosticsPreview`，滚动到底后预览块在滚动区视口内）、真实导出成功结果态（patch `showSaveDialog` 到临时 zip 路径）；每状态 `modal` 在视口内且不撑满屏、close/footer 按钮在视口内且命中可点，真实点击取消/关闭/预览/导出；`dialog scrollWidth=588 clientWidth=588`。
  - 通知（ErrorCenter）：10 条长错误，抽屉内无横向溢出、可纵向滚动；滚动到底后 sticky actions 与「导出诊断包…」在视口内并真实点击打开诊断对话框。
  - 设置 -> 智能体与运行：最近导出历史含成功导出记录，长编号/路径行无横向溢出。
- 结果：`1082/1082` 断言通过（G6）。Electron 窗口由 `BrowserWindow.setSize` 调整并断言 `innerWidth/Height` 与目标一致。
- 备注：为制造 20 个会话，脚本用 `window.sparkii.createSession` 创建真实会话记录（未像 `diagnostics.spec.ts` 那样写 jsonl fixture），因此真实应用预览选中会话时返回 `DIAG_SESSION_NOT_FOUND：所选会话不存在或不可读取`；该预览错误态在对话框内部正常换行、不破布局、按钮仍可点（见 `indep-electron-dialog-preview-1024x700-dark.png`）。这是测试数据夹具限制，不是本次 UI 修复缺陷；成功导出结果态是在不勾选会话内容时完成的。

---

## 3. 对新增测试可证伪性的独立核对

### 3.1 断言抽查（真实 DOM 度量，不是存在性断言）

- `apps/desktop/e2e/diagnostics-ui-layout.spec.ts:130-141`：`documentElement/body/modal/body/dialog/scroll/actions` 逐个断言 `scrollWidth <= clientWidth`，并断言 `overflowX` 不是 `auto/scroll`。
- `diagnostics-ui-layout.spec.ts:143-148`：`modal`、`actions`、`close`、每个 footer button 用 `getBoundingClientRect` 断言在视口内且宽高 > 0；`:164-171` 对 picker 断言 `overflowY`、`scrollHeight > clientHeight`、`scrollTop > 0`、最后一项在 picker 内可见。
- `diagnostics-ui-layout.spec.ts:205-210`：`closeButton` 断言 `toBeInViewport` 并真实 `click()` 后断言对话框卸载；`:219-255` 长失败/长结果真实点击「导出」「取消」「再导一份」「关闭」，并断言长错误/长路径文本真实存在且无溢出；`:258-314` ErrorNotice 真实点击 4 个按钮并断言 `__harnessClicks` 数组包含 `retry/export/notifications/close`；`:316-351` ErrorCenter 滚动到底后 `exportAll` 在视口内并真实点击；`:353-453` UpdateDialog 断言 body `overflowX` 不是 `hidden` 且为 `auto|scroll`、文本包含 60 段长串/220 位哈希/长路径、每块 `scrollWidth<=clientWidth`、滚到底最后 highlight 可见、真实点击「立即下载」「稍后提醒」并断言 clicks；`:455-493` 设置更新说明无溢出且 `overflowWrap=anywhere`；`:495-532` 历史行逐行无溢出且不越出 surface。
- `apps/desktop/e2e/diagnostics-ui-electron.spec.ts:147-166`：真实 Electron 中同样的真实 DOM 度量 + picker 滚动；`:255-262` 视口/主题矩阵断言 picker 可滚且最后一项可见；`:271-277` 预览真实点击；`:301-321` ErrorCenter 导出真实点击、成功结果真实导出并断言按钮/内容；`:323-343` 设置历史行无溢出。

### 3.2 独立变异验证（证明同一组谓词确实会失败）

在不修改仓库文件的前提下，由独立脚本在已渲染页面注入回退样式后复测同一组谓词：

- **B1 回退模拟**（`update-notes` 1024×700 light）：注入 `.ui-modal-body{overflow-x:hidden}` + `.update-dialog-notes/summary/highlights/li{overflow-wrap:normal;word-break:normal;white-space:nowrap}` 后，body `scrollWidth=9234 > clientWidth=480`、notes `9217 > 446`，即现有测试的 `scrollWidth<=clientWidth` 谓词会失败。
- **原 owner 问题回退模拟**（`dialog-config` 1024×700 light，20 会话）：注入 `.ui-modal{display:block;max-height:none}` + `.diagnostics-dialog{min-width:900px}` + `.diagnostics-dialog-sessions{max-height:none;overflow:visible}` 后，modal rect `top=-120.5 bottom=820.5` 超出 700 视口、actions `right=1118` 超出 1024、dialog `scrollWidth=900 > modalBody clientWidth=620`、picker `scrollHeight=504 = clientHeight=504` 不再可滚动；对应的视口内/无溢出/内部滚动断言全部会失败。

结论：新增 Playwright 布局测试与真实 Electron 测试均基于真实 DOM 几何、滚动位置、命中与实际点击/状态变化，可证伪；不是“永远为真”的断言。

### 3.3 轻微测试强度观察（非阻塞）

1. `diagnostics-ui-layout.spec.ts:194` 断言 `getByText('最多选择 5 个会话')` 可见，但该提示在 picker 中始终渲染，不能单独证明已选 5 项；不过前面的 `options.nth(i).check()` 本身会断言每个 input 变为 checked。独立验证额外断言了 `:checked` 数量 = 1/5 以及第 6 项 disabled。
2. 现有测试对预览/失败态用 `toBeVisible()`（滚动区外元素也算 visible）；独立验证补充了滚动到底并断言预览/失败块与滚动区视口相交。
3. Electron 测试主题用 `document.documentElement.classList.toggle('dark')` 模拟；独立验证同样方式，布局/CSS 变量一致，属于证据强度限制，不是功能失败。

---

## 4. 独立复跑命令与结果

### 4.1 工具链

| 命令 | 结果 |
|---|---|
| `pnpm typecheck`（root） | exit 0（10 packages） |
| `pnpm lint`（root） | exit 0，0 errors / 136 warnings（均为既有未使用变量 warning） |
| `cd apps/desktop && pnpm build:renderer` | exit 0；`dist` 构建成功；`[check-renderer-bundle] OK: no Node-only markers` |
| `cd apps/desktop && pnpm build:main` | exit 0；`dist-electron/main/index.js`、preload、worker 等生成成功 |

### 4.2 Playwright E2E（独立重跑）

| 命令（`apps/desktop` 下） | 结果 |
|---|---|
| `pnpm exec playwright test e2e/diagnostics-ui-layout.spec.ts --reporter=line` | **7 passed (26.4s)** |
| `pnpm exec playwright test e2e/diagnostics-ui-electron.spec.ts --reporter=line` | **1 passed (1.2m)** |
| `pnpm exec playwright test e2e/diagnostics.spec.ts --reporter=line` | **7 passed (26.8s)** |

### 4.3 Vitest（独立重跑）

| 命令（仓库根下） | 结果 |
|---|---|
| `pnpm exec vitest run apps/desktop/test/diagnostics-export-dialog.test.tsx apps/desktop/test/diagnostics-ui.test.tsx apps/desktop/test/tender-radar-preflight-diagnostics.test.ts` | **3 files / 22 tests passed (11.97s)** |
| `pnpm exec vitest run apps/desktop/test/diagnostics apps/desktop/test/diagnostics-export-dialog.test.tsx apps/desktop/test/diagnostics-ui.test.tsx apps/desktop/test/update-dialog.test.tsx apps/desktop/test/error-center.test.tsx apps/desktop/test/error-center-shell.test.tsx apps/desktop/test/error-center-reconcile.test.tsx` | 首轮 17/18 文件通过、110/111 tests：`diagnostics-export-service.test.ts > cancel keeps token unused…` 在 5s 默认超时下耗时 5224ms 超时（并行负载）；**单独重跑该文件 6/6 passed (4.82s)**；整套**复跑 18 files / 111 tests passed (17.56s)** |
| `pnpm exec vitest run apps/desktop/test/settings-view.test.tsx apps/desktop/test/settings-account-pane.test.tsx apps/desktop/test/settings-redesign.test.tsx` | **3 files / 40 tests passed (10.09s)** |

### 4.4 独立脚本结果

- 独立 harness 脚本：`total=2899, passed=2899, failed=0`；分项：G1 2402、G2 184、G3 186、G3 falsifiability 1、G1 falsifiability 1、G4 error-notice 36、error-center 44、settings-update 32、settings-history 12、G5 runtime 1。完整结果保存在 `.acceptance-out/ui-fix-0-2-6/independent/harness-metrics.json`（`harness.log` 同目录）。
- 独立 Electron 脚本：`total=1082, passed=1082, failed=0`；保存于 `.acceptance-out/ui-fix-0-2-6/independent/electron-metrics.json`（`electron.log` 同目录）。
- 独立截图：`.acceptance-out/ui-fix-0-2-6/independent/indep-*.png`（共 85 张，覆盖 1024×700 / 1280×800 浅深色、harness + Electron）。
- 原证据目录 `.acceptance-out/ui-fix-0-2-6/`：检查了现有 38 张截图（4 视口 × 浅深色 dialog sessions、preview、failure、result、update top/bottom、settings update/history、error notice/center、Electron account drawer/dialog/result/error-center/settings-history），内容与文件名/状态一致；独立补拍补齐了原证据未覆盖的 0/1/20 勾选态、Electron 1280×800/深色等组合。

---

## 5. 非阻塞观察与后续建议

1. **真实 Electron 未覆盖 UpdateDialog 长内容**：与 r2 审核结论一致；本次 UpdateDialog 回归在真实 Chromium（Playwright harness，真实 `UpdateDialog` 组件 + 真实 `apps/desktop/src/styles.css` 与 `@sparkii/ui/styles.css`）中验证，CSS 渲染引擎一致；建议后续可在真实 Electron 里补一条长 release-note 冒烟。
2. **Electron 预览选中会话夹具**：独立 Electron 脚本未写会话 jsonl fixture，预览态显示 `DIAG_SESSION_NOT_FOUND` 提示且布局/按钮保持正常；这不影响布局验收，但若未来要做真实会话内容导出布局验证，可在临时数据目录写 jsonl + `chat_sessions.pi_session_file`（参考 `diagnostics.spec.ts` E2E(d)）。
3. **全局 body 注释**：`packages/ui/src/styles.css:123-124` 注释仍写“窄窗口不横向溢出”，实际由诊断作用域覆盖保证；建议后续顺手同步注释（非功能）。
4. **`diagnostics-export-service.test.ts` 5s 超时**：并行跑全套时偶发一次 5224ms 超时，单独/复跑均通过；属既有测试超时阈值偏紧，与 UI 修复无关。

---

## 6. 最终结论

**PASS**。`79c46245` 中 owner 报告的两个诊断导出对话框 UI 问题（横向显示不全、20 会话撑满屏幕）已由独立 harness 与真实 Electron 在 4 视口 × 浅深色、0/1/5/20 会话、预览/失败/成功态下复验修复；全局 Modal B1 回归（UpdateDialog 长 URL/哈希/路径 + sticky actions）已闭合且其它 modal/drawer 未退化；新增布局测试/E2E 断言为真实 DOM 度量与真实点击，可证伪；typecheck/lint/build 与相关定向测试全部通过。未修改产品代码或现有测试，仅新增本报告并本地提交（未 push/PR）。临时脚本与临时数据目录均用 `node fs.rmSync` 清理。
