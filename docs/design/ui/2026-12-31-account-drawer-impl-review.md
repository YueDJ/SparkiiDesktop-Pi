# 0.2.6 账号抽屉重设计实施结尾审核：PASS（可进入独立 UI 验收）

审核对象：`account-drawer-redesign` 分支 `a58549bf`（`feat(ui): redesign account drawer per UIUX spec`，基于 `eba73885` main，未 push）；变更 13 文件 +1435/-264：`packages/ui/src/patterns/Shell.tsx`、`packages/ui/src/styles.css`、`DESIGN.md`、2 个新 E2E、harness 及 6 个测试文件。
设计真源：`design-diagnostics/notes/account-drawer-redesign.md`、`account-drawer-redesign.html`、`shots-account-drawer/`。
审核范围：只审不改产品代码，对照设计稿逐项核对 owner 要求、三态/主题/键盘/测试可证伪性/范围与既有功能回归，独立复跑关键测试与真实 Electron 布局回归；仅新增本报告并本地 commit（E2E 产生的 untracked `apps/desktop/test-results` 已清理，工作树保持干净）。
结论：**PASS（可进入独立 UI 验收）**。设计稿要求的文案删净、服务地址精简、三块布局、反馈问题位置与行为、钉底红色退出登录及两段式原位确认、三态/主题/键盘/testid/DESIGN.md 同步均已落地；新增测试为真实 DOM 度量/键盘/点击/计算样式断言，未发现坏路径也绿或既有功能回归。

---

## 1. 对照设计稿逐项核对

### ① 文案删净（§3 before→after；设置入口说明删除但功能保留）

- `Shell.tsx:628-792` 账号抽屉已重构为身份块 + 入口区 + footer：
  - 6 个分区标签（平台身份 / 本机身份 / 平台连接 / 知识与数据 / 遇到问题？ / 应用设置）全部移除；
  - 删除 `由平台提供 / 由平台托管`、`知识与数据由平台管理员统一管理…`、`导出诊断包发给支持…`、`未登录。登录后知识库与招标雷达由平台下发。`、`设置`副标题`模型 · 知识库 · 审计 · 关于`、`凭据保存在主进程安全存储…`；
  - 托管身份次行：有邮箱显示掩码邮箱（`title` 完整邮箱），无邮箱留空；未托管次行仅 `本机账号`；
  - 设置入口行只保留 `设置` + chevron，点击仍关闭抽屉并 `onOpenSettings()`（无回调时 `onNavigate('settings')`），功能入口保留；
  - `管理知识与数据` 按设计删除（设置页仍可达知识库），测试相应改为断言该按钮不存在且设置行可用；
  - `登录状态无法保存…` / `平台退出失败` 作为功能反馈保留；退出后果句只在确认态出现。
- 独立测试断言：`account-drawer-redesign.test.tsx:58-89` 对三态禁止旧说明/分区标签并断言 `platform-managed-note`、`account-feedback-section`、初始 `platform-logout-note` 不存在；`account-drawer-layout.spec.ts:149` 矩阵在真实 Chromium 中再次断言 12 个旧文案不出现；Electron 真实应用同样断言 forbidden 列表。托管 live 可见文本核对与设计 §3 末行一致（`账号`、`陈伟`、掩码邮箱、`已连接`、`平台 · host`、`外观/浅色/深色/跟随系统`、`设置`、`反馈问题`、`退出登录`），无解释性句子。

### ② 服务地址一行精简 `● 平台 · host` + title 完整 URL

- `Shell.tsx:173-205`：
  - `platformHost` 从 `platform.baseUrl` 取 host（保留非默认端口，去协议/路径/查询）；无协议时回退去 scheme/路径；
  - `platformAddressText`：有 host 输出 `平台 · host`；未配置输出 `未配置`；非 live/probing 追加 `（连接已过期）`；
  - 地址行 DOM `Shell.tsx:654-658`：6px 状态点（live 绿色，其余 `--color-textMuted`）+ `.ui-account-addr-txt` 单行省略，外层 `.ui-account-addr` 的 `title` 为完整 `platform.baseUrl`；未托管显示 `○ 未登录到平台`。
- 核对：`platformAddressText` / `platform-identity-address` 在 `account-drawer-redesign.test.tsx:125-183` 覆盖 live、expired（`平台 · 10.0.0.12:9380（连接已过期）` + title 完整含 `/api`）、local（`未登录到平台`）、未配置（`未配置`）；`account-drawer-layout.spec.ts:390` 长 host 场景断言只显示 host、`title` 完整 URL、`scrollWidth>clientWidth` + `text-overflow:ellipsis`、无横向滚动；实际截图与设计一致。

### ③ 三块布局：身份块 / 入口区（外观 + 设置 + 反馈问题同形行）/ 钉底 footer；抽屉头固定/body 可滚/footer 固定、360 宽、800/560 高 footer 在视口内、无横向滚动

- CSS `packages/ui/src/styles.css:647-727`：
  - `.ui-account-drawer .ui-drawer-body { padding:0; overflow:hidden; display:flex; flex-direction:column; min-height:0 }`；`.ui-account { flex:1; height:100%; min-height:0; flex column }`；`.ui-account-body { flex:1; min-height:0; overflow-y:auto; overflow-x:hidden }`；`.ui-account-foot { flex:none; border-top:1px solid var(--color-border); padding:8px }`；头由公共 `.ui-drawer-head` 固定，实现“头固定 / body 可滚 / footer 钉底”。
  - 身份块 `.ui-account-ident { padding:16px 16px 14px; gap:10px }`，头像 36px 圆角 10（平台态 `--color-primary/onPrimary`，本地态 `--color-surfaceMuted/textSecondary` 区分），名字 15/600、次行 12 muted、状态徽标 22px 高；设计尺寸与 token 对齐。
  - 入口区 `.ui-account-list { border-top; padding:6px 8px }`；外观行 48px 三段控件原样保留（`ui-seg`/`ui-seg-btn` 未改）；设置与反馈问题同用 `.ui-account-row`（44px、13px、hover `surfaceMuted`、右侧 chevron），无副标题、无 primary。
  - footer 独立分隔线 + 8px padding + 44px 行，位于 `.ui-account` body 之后，内容不足时也贴底。
- 实测证据：
  - `account-drawer-layout.spec.ts` 矩阵覆盖 live/expired/local × 浅深色 × `1024x700` / `1280x800` / `1024x560` / `1280x560`：真实 DOM 断言 drawer 宽 359–361、doc/body/drawer/drawerBody/ident/list/footer `scrollWidth<=clientWidth`、footer 顶底都在视口内且位于 head 下方、`body overflow-y` 为 auto/scroll；
  - 短屏测试将视口压到 `1024x360`，断言 `.ui-account-body` 内部溢出，`scrollTop` 真正变化，header/footer 坐标保持不变，footer 底 ≤ 视口高；
  - 真实 Electron `account-drawer-electron.spec.ts` 在 1024x700 / 1280x800 / 1024x600 / 1024x560 浅深色复核 live/expired/local 与 confirm 态，footer 均在视口内；
  - 独立查看本轮生成截图（`.acceptance-out/account-drawer-redesign/` gitignored）：`electron-account-live-1280x800-light/dark.png`、`electron-account-expired-1024x700-light/dark.png`、`electron-account-local-1024x700-light/dark.png`、`electron-account-confirm-1024x700-*.png`、`account-live-short-560.png` 与设计 shots 布局一致，无横向滚动/裁切。

### ④ 反馈问题位置与行为

- DOM 顺序为 外观 → 设置（`account-settings-row`）→ 反馈问题（`account-feedback-open`），在 `Shell.tsx:718-741`；反馈问题为 `.ui-account-row`（非 primary），位于设置下面；外层旧 `account-feedback-section` 已删除。
- 点击处理 `Shell.tsx:733-739`：`closeDrawer()` 后调用 `props.onOpenDiagnosticsExport?.()`；设计要求的“仍关抽屉 + 开导出对话框”保留。`account-drawer-layout.spec.ts:346` 真实点击断言抽屉关闭并收到 `feedback-open` 回调；`diagnostics.spec.ts` E2E (a) 真实 Electron 点击 `account-feedback-open` 后导出对话框打开并完成导出，7/7 通过。

### ⑤ 退出登录钉底红色行 + 两段式原位确认

- 视觉/位置：`.ui-account-foot` 钉底 + `.ui-account-logout` 44px 通栏左对齐，`color: var(--color-risk)`、无图标、hover `--color-riskBg`；浅/深色测试用计算样式断言 logout 颜色等于解析后的 `--color-risk` 且不等于 `--color-text`（`account-drawer-layout.spec.ts:220-238` 与 Electron 同断言）。
- 两段式确认（`Shell.tsx:745-791`）：
  - 第 1 步只有 `退出登录`，不显示后果说明；点击只 `setLogoutConfirm(true)`，不调用宿主登出；
  - 第 2 步原位替换为 `确定退出登录？`（`aria-live="polite"`）+ `知识库与招标雷达需重新登录`（`platform-logout-note`）+ 右对齐 `[取消]`、`[退出登录]`（`platform-logout-confirm`，`ui-btn--danger`，`aria-describedby` 指向 why 句）；
  - 默认焦点落取消：`useLayoutEffect`（`Shell.tsx:425-440`）在确认态聚焦 cancel ref，取消/Esc 后 `wasLogoutConfirmingRef` 触发业务按钮回焦；
  - Esc 回退：`Shell.tsx:443-469` 使用 window capture 捕获阶段，早于 Drawer 的 document Esc，阻止默认/冒泡并只退出确认态、清错误；不关闭抽屉；Playwright 与 Electron 真键盘测试均验证 drawer 仍打开、confirm 消失、焦点回到 `platform-logout`；
  - Tab 焦点陷阱：确认态 Tab/Shift+Tab 在 取消 ⇄ 退出登录 间循环，不跑出确认区；单测/Playwright/Electron 均验证；
  - 未登录/未托管：`(platform?.managed ?? false) && props.onPlatformLogout` 条件使 footer 整块不渲染（本地态无 footer、无退出登录），`§6-3` 与 Electron 均验证；
  - 确认后并发/错误：`logoutPlatform`（`Shell.tsx:471-484`）busy 时确认按钮显示 `退出中…` 并 disabled；失败/异常写入 `退出登录失败，请重试` 到 footer 上方 `p[role=alert][data-testid=platform-logout-error]`，抽屉不关、保留确认态与重试；取消/Esc 清错误；
  - 真实登出语义未变：`Shell` 仍只调用 `props.onPlatformLogout()`；`App`/IPC 层未改，`account-logout-entry.test.tsx` 验证确认前 `platformLogout` 未调用、确认后调用一次且带 `{ clearManaged: true }`，platform-status 翻 `managed:false` 后同抽屉就地切到本地未登录态。
- 测试：`account-drawer-redesign.test.tsx:185-239`、`account-logout-entry.test.tsx:44-210`、`account-drawer-layout.spec.ts:289-344`、`account-drawer-electron.spec.ts:302-329` 覆盖默认焦点、Tab 循环、Esc 回退、busy/失败、成功切换本地；均通过。

### ⑥ 三态 / 主题 / 键盘 / testid / DESIGN.md / 回归

- 三态：
  - live：状态 `已连接`、无登录/重新登录按钮、无 primary、footer 退出登录；
  - expired：状态 `已过期`（中性徽标）、地址追加 `（连接已过期）`、身份块 ghost `重新登录`（点击调用 `onPlatformLogin`）、无 primary、footer 仍在；
  - local：身份次行 `本机账号`、状态 `未登录`、地址 `未登录到平台`、唯一 primary `登录`（点击调用 `onPlatformLogin`）、无重新登录、无 footer；
  - `platformStateLabel`（`Shell.tsx:173-182`）将 degraded/expired 文案对齐为 `未连接`/`已过期`，无测试依赖旧文案（全范围检查未发现旧标签回归）。
- 主题/token：CSS diff 未引入新色值/raw hex，全部使用现有变量（`surfaceElevated` 浅 `#FFFFFF`/深 `#191A1D` 与设计一致；`risk`/`ok`/`textMuted` 等既有 token）；浅深色截图与测试计算样式验证。
- 键盘可达/焦点顺序：Drawer 焦点 scope 保留；live 顺序为 `关闭 → 浅色 → 深色 → 跟随系统 → 设置 → 反馈问题 → 退出登录`；expired 在身份块先出现 `重新登录`；Playwright 与 Electron 真实 Tab 顺序断言通过；确认态焦点陷阱/Esc 回退通过。
- testid 契约：`platform-identity-name/-email/-state`（托管身份块保留）、`platform-identity-address`、`platform-logout`、`platform-logout-confirm`（新增）、`platform-logout-note`（移到确认态）、`platform-logout-error`、`account-feedback-open`（行按钮）、`account-settings-row`（新增）均按设计；`platform-managed-note`、`account-feedback-section` 已删除；`account-address` 为设计标注可选项，未添加不影响契约。
- `DESIGN.md`：已同步主题切换入口（账号抽屉 → 外观）、底部状态栏信任说明（信任说明只在 设置 → 关于 / 审计，抽屉只放状态与控件）、账号抽屉入口区结构与两段式退出登录；与设计稿 §6 契约影响说明一致。
- 既有功能回归：
  - 外观切换（`ui-shell-patterns` 等单测）、设置导航（单测点击 `account-settings-row` 调 `onOpenSettings()`）、反馈问题打开诊断导出（`diagnostics.spec.ts` E2E (a)）、诊断对话框布局（`diagnostics-ui-layout.spec.ts` 7/7）、真实 Electron 诊断流程（`diagnostics-ui-electron.spec.ts` 1/1）、更新对话框消息换行等均通过；
  - `git diff eba73885..HEAD` 仅涉及账号抽屉相关 Shell/CSS/测试/harness/DESIGN.md，无无关代码混入。

---

## 2. 独立复跑结果

| 测试 | 结果 |
|---|---|
| `vitest run` 6 个定向文件（account-drawer-redesign / account-logout-entry / b03-managed-entries / diagnostics-ui / shell / ui-shell-patterns） | **6 files / 76 tests passed**（40.7s） |
| `playwright test e2e/account-drawer-layout.spec.ts` | **5 passed**（42.1s） |
| `playwright test e2e/account-drawer-electron.spec.ts`（真实 Electron） | **1 passed**（20.3s） |
| `playwright test e2e/diagnostics-ui-layout.spec.ts` | **7 passed**（27.5s） |
| `playwright test e2e/diagnostics-ui-electron.spec.ts`（真实 Electron） | **1 passed**（1.2m，首次独立启动在 `createSession` 前出现 page closed 环境抖动，原样重跑通过） |
| `playwright test e2e/diagnostics.spec.ts` | **7 passed**（31.5s） |

工作树在清理 `test-results` 后 `git status --short` 为空。截图证据位于 `.acceptance-out/account-drawer-redesign/`（gitignored）。本轮未重复实施者所述的全量 typecheck/lint/build；其报告全量 `pnpm test` 因并行 forks OOM 未完成，后续独立验收/CI 以完整流水线为准。

---

## 3. 测试可证伪性评估

- **真实 DOM 度量**：矩阵断言 drawer 宽度 359–361、各层 `scrollWidth<=clientWidth`、`overflow-x` 非 auto/scroll、footer/head/button 的 `getBoundingClientRect` 边界、body `overflowY` 与滚动前后 header/footer 坐标稳定；长 host 断言 `scrollWidth>clientWidth` + `ellipsis/nowrap` + `title` 完整 URL；设计尺寸/长内容均非仅检查“存在”。
- **真实交互与键盘**：点击设置/反馈问题触发宿主回调并关闭抽屉；确认态默认焦点取消、真实 Tab/Shift+Tab 循环、Esc 回退且抽屉不关、焦点回业务按钮、确认后切本地；Playwright 与真实 Electron 都执行真实 `page.keyboard.press` / click。
- **错误态**：单测模拟挂起 Promise、断言 `退出中…` disabled、失败 alert role/文本/位于 footer 上方且抽屉不关；确认前不调用宿主入口、确认后仅一次，App 接线断言 `{ clearManaged: true }` 语义。
- **坏路径检查**：forbidden 文案列表同时覆盖旧分区标签、旧说明句、已删入口；确认态后果句初始/取消后 `toHaveCount(0)`，不是仅测出现；dark token 通过解析 CSS 变量并与 `--color-text` 区分，避免只测常量。
- **较弱/覆盖边界（非阻塞）**：
  - 真实 Electron 用例覆盖三态多视口/浅深色/确认态键盘，但未在 Electron 内真正完成一次成功退出确认（成功确认在 Playwright harness + Vitest App 接线中验证）；登录按钮真实点击会拉真实登录窗，故仅在单测验证回调；
  - 三态 `degraded`/`revoked` 等其它平台枚举未纳入 UI 矩阵（设计要求三态 live/expired/local）；
  - 真实 Electron `diagnostics-ui-electron` 一次启动抖动已如实记录，重跑 1/1 通过。

---

## 4. 非阻塞观察/建议

1. **状态徽标小圆点**：设计 HTML mockup 的 `.state.ok::before` 带 6px 点，当前实现 `.ui-account-state` 仅文字+底色（旧实现也如此，设计文档 §4.1/§6 CSS 未强制该点）；若追求高保真可后续补点，不影响内容/交互验收。
2. **退出登录字重/错误提示样式**：mockup `.logout` 为 550 字重、错误 `.alert` 带边框/浅红底；实现沿用按钮继承字重与简洁红字错误行，设计文档 §4.4/§6 未列为硬指标，属于视觉细节。
3. **本地态名字 testid**：设计 §4.1 通用描述提及 `platform-identity-name`，当前仅托管态保留该 testid（未托管沿用旧结构未加）；现有测试已明确本地态无此 testid；若独立验收要求本地也挂，可补 `data-testid="platform-identity-name"`，无功能影响。
4. **未配置且过期的地址文案**：`platformAddressText` 会输出 `未配置（连接已过期）`；设计表对“未配置写未配置”和“过期加后缀”两规则叠加时未明示，当前组合语义合理；如需严格字面可后续确认。
5. **验证留档**：真实 Electron 启动偶发 page closed（已重跑通过）、全量 `pnpm test` 并行 OOM 与 typecheck/lint/build 尚未由本审核重复执行，建议独立验收阶段保留完整 CI 日志与最终截图/构建产物。

---

## 5. 最终结论

**PASS（可进入独立 UI 验收）**。账号抽屉重设计在 `a58549bf` 中已按 UIUX 设计稿完整落地：啰嗦说明与分区标签清零、地址行只显示 host 且 `title` 给出完整 URL、三块布局与 360 宽/560 高钉底 footer 经实测无横向溢出、反馈问题位于设置下方并保持关抽屉开导出、退出登录为钉底红色行并具备默认取消焦点的原位两段确认与 Esc/Tab/失败/成功切换语义、三态与浅深色/键盘/testid/DESIGN.md 均对齐；新增测试可证伪且独立复跑 76 单测 + 5 布局 + 1 真实 Electron + 7 诊断布局 + 1 诊断 Electron + 7 诊断 E2E 通过，未发现阻塞缺陷。
