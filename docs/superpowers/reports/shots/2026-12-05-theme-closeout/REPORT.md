# 主题收尾（字号 / 旧色值 / 跟随系统）— 证据与改动说明

分支：`YueDJ/theme-closeout`（基于 `origin/main` `48e4ac0`）
状态：**不合并**，等设计/owner 复核。

## 1. 字号真源：11.5px

**结论：本分支基线已经满足契约，`size-xs` 无需再改。**

- `packages/theme/src/sparkii.ts:11` 已是 `'size-xs': '11.5px'`；`11.5/12/13/14/15/18/22/28` 八档完整。
- `DESIGN.md:27` 的刻度就是 `11.5 / 12 / 13 / 14 / 15 / 18 / 22 / 28px`，未改动。
- 测试已锁 11.5：`packages/theme/test/sparkii.test.ts:75-82`；没有断言 `11px` 的地方。
- 因此本次 Part 1 的交付是**布局复核**，不是改 token（避免把已经正确的代码改回去）。

### 布局复核（真实 Electron + 真实组件，1280×800 / 1024×768）

量尺定义：`scrollWidth == clientWidth` 视为不溢出/不截断；`lines` 为 Range 统计的实际行盒数。

| 目标 | 1280×800 浅 / 深 | 1024×768 浅 / 深 |
| --- | --- | --- |
| 侧栏会话历史（3 行） | 3 行，行宽 223/223，无溢出 | 3 行，行宽 167/167，无行溢出 |
| 首页「最近会话」两行 | name 318/318，meta 318/318 | name 271/271，meta 271/271 |
| 标书列表元信息 `.bw-proj-meta` | 200/200 | 355/355 |
| 标书路径/更新时间（11.5px） | 200/200，1 行；更新 1 行 | 355/355，1 行；更新 1 行 |
| 抽屉 `.ui-account-action-sub` | 132/132，1 行 | 132/132，1 行 |
| 设置页描述 `.ui-settings-row-desc` | 208/208，4 行（按宽度正常换行） | 160/160，5 行（正常换行） |
| 文档横向溢出 | 无 | 无 |

> 唯一出现的截断是 1024 下侧栏会话**标题**：`.ui-session-name` 119/130，`13px` 字体 + `text-overflow: ellipsis` + `title` 提示。该行不是 `size-xs`，与 11.5px 无关，是 1024 左栏 184px 的既有设计；如需完整标题可悬停查看。

## 2. 写死的旧色值：分类处理

| 位置 | 旧值 | 处理方式 |
| --- | --- | --- |
| `apps/desktop/agents/bid-writing/surface/figure-converter.ts` PALETTE blue/green/orange | `#EFF6FF/#2563EB/#1E293B` 等 9 个值 | 收成 `EXPORT_PALETTE.canvas`，注释说明“导出物永远浅色”，值不变 |
| 同文件 `toSvg` 画布底 | `#ffffff` | `EXPORT_PALETTE.background` |
| 同文件连线文字/节点条目 | `#475569` ×2 | `EXPORT_PALETTE.textSecondary` |
| 同文件 `.drawio` 节点样式 | `#EFF6FF` / `#2563EB` | `EXPORT_PALETTE.drawio` |
| `apps/desktop/electron/main/index.ts` BrowserWindow 底色 | `#F5F7FB` | 读 `localStorage['sparkii-theme']`；深色用 `sparkiiDark.color.bg`（`#09090A`），浅色/读不到回落 `sparkiiLight.color.bg`（`#F2F3F5`）。无第二套存储 |
| `packages/ui/src/icons/index.tsx` SparkiiMark 渐变 | `#4C8DFF/#2563EB/#1E40AF` | **保留**，加注释：品牌标识，不随主题换色 |
| `packages/ui/src/styles.css` 文件类型图标底 | `#64748B` | 改 `var(--color-textMuted)` |
| `packages/ui/src/styles.css` 用户消息里的技能 chip | `rgba(255,255,255,.18)` | 改 `color-mix(in srgb, var(--color-onPrimary) 18%, transparent)`（见 Part 3） |
| `packages/ui/src/styles.css` 更新徽标文字 | `--color-warn` / `--color-ok` | 改 `--color-warnInk` / `--color-okInk`，浅色对比度 4.48/4.39 → 5.05/5.78（见 Part 3） |

说明：`contract-review`/`tender-radar` 的文档纸面 `#fff` 未动，它们是文档预览纸面，和导出物同理，不应跟主题变深。

### 窗口底色的验证（真实 Electron）

| 启动时 `sparkii-theme` | `BrowserWindow.getBackgroundColor()` | 渲染层 `.dark` |
| --- | --- | --- |
| 未设置 | `#F2F3F5`（浅色兜底） | 无 |
| `dark` | `#09090A` | 有 |
| `light` | `#F2F3F5` | 无 |

实现：窗口先 `show: false` 加载，读取同一个 `sparkii-theme` 键后 `setBackgroundColor`，再 `show()`；读取失败/首次启动保持浅色兜底。没有新增存储键或主进程主题状态。

## 3. 跟随系统与深色浮层复核

### 跟随系统

- 真实 app 中把选择固定为 `system`，再切换 `prefers-color-scheme`：`.dark` 即时跟随，`localStorage` 仍是 `system`，抽屉与设置页的高亮都停在「跟随系统」。
- 新增断言锁住“系统变化不改用户选择、不挪高亮”：`apps/desktop/test/shell-theme.test.tsx`。

| 尺寸 | 系统浅 → 深 | 系统深 → 浅 | 抽屉高亮 | 设置页高亮 |
| --- | --- | --- | --- | --- |
| 1280×800 | dark: false → true | true → false | 跟随系统 | 跟随系统 |
| 1024×768 | false → true | true → false | 跟随系统 | 跟随系统 |

### 浮层 token 复核

逐项检查：账号抽屉与遮罩、审批抽屉、运行中心抽屉、命令面板、toast、tooltip、下拉菜单、更新提示条。

- 账号抽屉、审批抽屉、运行中心抽屉：`background: var(--color-surface)`、`border-left: var(--color-borderStrong)`、`box-shadow: var(--shadow-overlay)`。
- 命令面板：`background: var(--color-surface)`，遮罩 `var(--color-modalMask)`，边框 `var(--color-borderStrong)`。
- toast：`var(--color-toastBg/toastText)`；tooltip 文字/箭头同 `toastBg`；下拉菜单 `var(--color-surface)` + `borderStrong`；更新提示条 `warnBg/okBg` + `warnBorder/okBorder`。
- 唯一写死的白是用户主色气泡上的 chip（`rgba(255,255,255,.18)`），深色下主色反白会让 chip 几乎不可见；已换成 `color-mix(onPrimary 18%)`，不新增 token。
- 浅色更新徽标文字对比度不足 4.5：`warn` 4.48、`ok` 4.39；换成已有的 `warnInk/okInk` 后 5.05 / 5.78。深色两档同值，无视觉变化。

### 深色重点三处（量尺）

| 项 | 浅色 | 深色 | 说明 |
| --- | --- | --- | --- |
| 遮罩 + 卡片（命令面板） | 面板 `#FFFFFF` / 遮罩合成 `#AAACAE`，2.28:1 | 面板 `#121316` / 遮罩合成 `#040405`，1.10:1 | 深色靠 `borderStrong`（白 12%）+ `shadow-overlay` 定边 |
| toast 与背景 | `#16181C` / `#F2F3F5`，高对比 | `#212226` / `#09090A`，**1.25:1** | 文字对比度 13.8:1；面与面只靠阴影分离 |
| tooltip 箭头与边 | 箭头/气泡 `#16181C`，边无描边 | 箭头/气泡 `#212226`，边无描边，与背景 **1.25:1** | 文字 13.8:1；箭头与气泡同色，无接缝 |

### 关键文字对比度（≥4.5:1）

| 文字 | 浅色 | 深色 |
| --- | --- | --- |
| 首页最近会话 meta（11.5px） | 5.46 | 5.72 |
| 标书路径/更新时间（11.5px） | 5.46 | 5.72 |
| 抽屉 `.ui-account-action-sub`（11.5px） | 5.46 | 5.72 |
| 设置页描述（12px） | 5.46 | 5.72 |
| 命令面板 foot（11.5px） | 5.46 | 5.72 |
| 命令面板 hint（11.5px，选中行） | 4.75 | 4.56 |
| toast 文字 | 17.77 | 13.80 |
| tooltip 文字/箭头 | 17.77 | 13.80 |
| 更新徽标文字 | 5.05 | 7.13 |

## 证据截图

目录：`docs/superpowers/reports/shots/2026-12-05-theme-closeout/`
每个尺寸 × 主题组合（`light` / `dark` × `1280x800` / `1024x768`）覆盖以下状态：

- `home-*.png`：首页最近会话两行
- `workspace-*.png`：标书列表 + 侧栏会话历史（3 行）
- `account-drawer-*.png`：账号抽屉 + 主题三段控件
- `settings-*.png`：设置 → 外观描述行
- `palette-*.png`：命令面板 + 遮罩
- `surfaces-*.png`：toast / tooltip / menu 的 CSS 探针（同一套 token 下的实际渲染）

原始量尺：`evidence.json`；可复现脚本：`evidence.mjs`（真实 Electron，seed 三个标书项目）。
截图使用 `prefers-color-scheme` 模拟系统浅/深，选择档位固定为 `system`。

## 测试与 CI

- `pnpm typecheck`：通过（9 个 workspace）。
- `pnpm lint`：0 error，37 warning（与基线相同的既有 warning，未新增）。
- 相关测试：`packages/theme/test`、`bid-writing-figure`、`shell-theme`、`settings-redesign`、`bid-writing-polish-styles`、`surface-token-drift` 全绿（86 + 9 用例）。
- 本机全量 `pnpm test`：两次分别 7 / 4 个失败，集中在 `pi-runtime-pool-skill-isolation`、`pi-sdk-host-tools`、`windows-sandbox-spike`、`memory-truth-probe-daemon` 以及两个 chat-stream 性能超时；其中 2 个在 **HEAD（未改代码）** 上同样复现，属本机既有红。

### GitHub CI（ubuntu，按基线比对）

| 运行 | 结果 | 失败文件 |
| --- | --- | --- |
| PR #88 代码提交后的完整运行（`aed7a8e`，run `46870249823`） | **15 failed / 316 passed / 4 skipped** | 15 个 |
| main 基线（`46867766666`） | 15 failed / 314 passed / 4 skipped | 同一组 15 个 |

PR 比基线多 2 个 passed，正是本 PR 新增的 `bid-writing-figure` 导出色断言与 `shell-theme` 跟随系统高亮断言；失败文件清单 `comm` 比对：**main only = 0，PR only = 0**。失败集中在 Windows 路径/更新/工作区迁移类：
`action-normalizer`、`document-access`、`memory-truth-batch`、`runtime-action-router`、`task-grant-factory`、`tender-radar-model`、`update-watchdog`、`update/{install-transaction,power-cut,service,snapshot,updater-adapter}`、`workspace-file-service.integration`、`workspace-relocation`、`agent-host/tool-registry`。
没有主题/UI 用例新增失败；本次改到的 `bid-writing-figure` 与 `shell-theme` 在 CI 中通过。

## 需要设计侧确认的点

1. **账号抽屉没有遮罩**：`.ui-drawer-backdrop` 是 `background: transparent`（只负责点击关闭），浅/深都没有 scrim。要不要给抽屉一层 `--color-modalMask`？本次未加。
2. **`rgba(255,255,255,.18)` 的替代**：已用 `color-mix(in srgb, var(--color-onPrimary) 18%, transparent)`，没有专用 token。请确认这是“用户主色气泡上的次级 chip”想要的写法。
3. **更新徽标文字改 Ink**：浅色从 `warn/ok` 改为 `warnInk/okInk` 才过 4.5:1（4.48/4.39 → 5.05/5.78）。请确认可接受这一点点加深。
4. **深色 toast / tooltip 与背景的分离度**：`#212226` vs `#09090A` = 1.25:1，仅靠 `shadow-overlay`，没有描边。若要更“立”起来，需要设计决定是否加 `--color-borderStrong` 描边（tooltip 箭头也要同步描边）。
5. **深色命令面板与遮罩的分离度**：面板 `#121316` vs 遮罩合成 `#040405` = 1.10:1，靠 12% 白描边。请确认这是期望的深色层级。
6. **`--font-size-xs` 已是 11.5px**：如果主线预期是“从 11 改到 11.5”，说明该改动已在之前的 token v2 PR 落地；本次没有重复改动，DESIGN.md 也未动。
