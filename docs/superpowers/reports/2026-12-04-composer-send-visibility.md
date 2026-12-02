# 2026-12-04 发送键是一块灰：禁用/启用态的图标都不可见（招标雷达 + 所有聊天面）

基线：`main` `48e4ac0`（本分支 `YueDJ/sendbtn-fix`）
证据目录：`docs/memory-evidence/sendbtn-2026-12-04/`（4 张交付截图 + 4 张修复前对照 + 量尺 JSON + 两个可复跑的探针）
改动：`packages/ui/src/styles.css`（共用发送键）、`apps/desktop/agents/tender-radar/surface/radar.css`（雷达表面重置的作用范围）、
新增 `apps/desktop/test/composer-send-contrast.test.ts`。

## 1. 根因

发送键**不是**雷达自己画的：它是共用件 `packages/ui/src/patterns/ChatComposer.tsx` 里的
`.ui-composer-send`（雷达的 `.btn.primary` / `.icon-btn` 是这个面板里别的控件，例如"手动添加商机"）。
状态由 `actionDisabled` 决定：输入为空 → `disabled`（这就是默认看到的那颗），有字 → 启用。

真正在生效的是两条**雷达表面**的规则，不是 v2 的 disabled 令牌：

```
radar.css  .tender-radar button          { font:inherit; color:inherit }        (0,1,1)
styles.css .ui-composer-send             { color: var(--color-onPrimary) }      (0,1,0)   ← 被盖掉

radar.css  .tender-radar button:disabled { opacity:.48 }                        (0,2,1)
styles.css .ui-composer-send:disabled    { opacity:.35 }                        (0,2,0)   ← 被盖掉
```

- 第 1 条把图标颜色从 `--color-onPrimary` 换成 `--color-text`（浅 `#14161A` / 深 `#EDEFF2`），
  而底色仍是 `--color-primary`（浅 `#16181C` / 深 `#E8EAEE`）——图标与底色落进同一明度。
  声明值的对比度 **1.02 : 1**（浅）/ **1.05 : 1**（深），渲染后实测都是 **1.00 : 1**。
- 第 2 条把整颗键（底 + 图标）一起 48% 减光。图标已经和底同色，减光后**一个可见图标像素都不剩**：
  禁用态差分像素数 **0**，图标/底色对比度 **1.00 : 1**。

"是一块灰"因此是字面意思：不是"禁用得太淡"，而是圆圈里没有图标。

对用户猜想的核对：v2 的 `--color-disabled` / `--color-disabledBg` 值确实如描述（浅 `rgba(20,22,26,.35)` / `#E9EBEE`，
深 `rgba(237,239,242,.35)` / `#212226`），但这两个令牌在此前**一次都没有被任何 CSS 使用过**（`grep var(--color-disabled`
全仓为空），禁用态走的是 `opacity`。`--color-primary` / `--color-onPrimary` 这对反色本身没问题
（浅 17.77 : 1、深 16.35 : 1），问题是图标被换掉了颜色。

## 2. 改法

**共用件（一处，四个聊天面一起修）**

- `.ui-composer-send:active:not(:disabled)` → `background: var(--color-primaryActive)`（此前按下与悬停同色）。
- `.ui-composer-send:disabled` → `background: var(--color-disabledBg)`、`color: var(--color-textMuted)`，删掉 `opacity`。
  底与图标成对使用：`primary`/`onPrimary`、`disabledBg`/`textMuted`。禁用可以弱，但圆底形状与箭头轮廓都在。
- `transition` 里的 `opacity` 换成 `color`（不再有整体减光）。

**雷达表面（只收窄重置的命中范围，不加新色值）**

```
.tender-radar button:where(:not([class*="ui-"])), … { color:inherit }
.tender-radar button:disabled:where(:not([class*="ui-"])) { opacity:.48 }
```

- 颜色只补给雷达自己画的控件；共用组件（`ui-*`）自己声明颜色、自己管禁用外观。
- 用 `:where()` 而不是 `:not()`：`:not([class*=…])` 会把特异性从 (0,1,1) 抬到 (0,2,1)，
  反而盖住 `.btn.primary` (0,2,0)，雷达自己的主按钮（"手动添加商机"等）标签会变成正文色
  （浅色近黑底上不可读）。这个副作用是第一版改动跑探针时被按钮快照抓到的（6 个按钮颜色变了），
  换成 `:where()` 后归零（见 §3）。测试里也锁了这条。

圆角、尺寸、间距、`focus-visible`（3px 环 + 1px 强调边）全部未动，未新增任何写死色值。

## 3. 受影响范围

`.ui-composer-send` 有 5 个宿主，都在这次修复里：

| 宿主 | 文件 | 修复前禁用态 | 修复后 |
| --- | --- | --- | --- |
| 通用助手 | `apps/desktop/src/surface/standard-chat.tsx` | 2.20 / 2.91 : 1（弱） | 4.44 / 4.77 : 1 |
| 知识问答 | `apps/desktop/agents/knowledge-qa/surface/index.tsx` | 同上 | 同上 |
| 标书写作右栏 | `apps/desktop/agents/bid-writing/surface/standard-chat-bid.tsx` | 同上 | 同上 |
| **招标雷达** | `apps/desktop/agents/tender-radar/surface/components/radar-chat-surface.tsx` | **图标像素 0（看不见）** | 4.44 / 4.77 : 1 |
| 工作台 | `apps/desktop/src/workbench/Composer.tsx` | 同上 | 同上 |

只有雷达有 `.tender-radar button` 重置，所以"图标彻底消失"只在雷达；其余四处是"禁用得太淡"，
这次一并改成成对令牌。采购审核（`procurement-review/surface/styles.css`）有同样的
`.procurement button { color: inherit }` 重置，但它不渲染任何共用发送键/主按钮，本次未动（避免无实测的改动）。

雷达页面上其余 22 个按钮（`.btn.primary`、`.icon-btn`、ticker、建议卡等）的颜色/透明度/底色
修复前后逐项比对 **0 处变化**，探针把这批快照存在 `*-sendbtn-measure.json` 的 `buttons` 里。

## 4. 量尺（图标 vs 底色）

招标雷达聊天界面，1280×800，量的是**渲染结果**：同一位置拍两张（一张正常、一张把 `svg` 隐藏），
差分出图标像素取描边中心色，剩下的众数色取圆底；对比度按 WCAG 相对亮度计算。

| 主题 | 状态 | 修复前 底 / 图标 | 修复前对比度 | 修复后 底 / 图标 | 修复后对比度 | 图标像素数（前 → 后） |
| --- | --- | --- | --- | --- | --- | --- |
| 浅色 | 禁用（空输入） | `#909092` / `#909092` | **1.00 : 1** | `#E9EBEE` / `#666C74` | **4.44 : 1** | 0 → 166 |
| 浅色 | 启用（有字） | `#16181C` / `#16181C` | **1.00 : 1** | `#16181C` / `#FBFBFB` | **17.18 : 1** | 0 → 166 |
| 深色 | 禁用（空输入） | `#787A7D` / `#787A7D` | **1.00 : 1** | `#212226` / `#8A8D92` | **4.77 : 1** | 0 → 166 |
| 深色 | 启用（有字） | `#E8EAEE` / `#E8EAEE` | **1.00 : 1** | `#E8EAEE` / `#0D0F11` | **15.94 : 1** | 0 → 166 |

同一条共用规则在雷达之外（§3 的四张面）直测：

| 主题 | 状态 | 修复前 底 / 图标 | 修复前对比度 | 修复后 底 / 图标 | 修复后对比度 |
| --- | --- | --- | --- | --- | --- |
| 浅色 | 禁用 | `#AEAEB0` / `#FEFEFE` | 2.20 : 1 | `#E9EBEE` / `#666C74` | 4.44 : 1 |
| 深色 | 禁用 | `#5D5E61` / `#101114` | 2.91 : 1 | `#212226` / `#8A8D92` | 4.77 : 1 |
| 浅色 | 启用 | `#16181C` / `#FBFBFB` | 17.18 : 1 | 同左（未变） | 17.18 : 1 |
| 深色 | 启用 | `#E8EAEE` / `#0D0F11` | 15.94 : 1 | 同左（未变） | 15.94 : 1 |

令牌对的解析值（不含抗锯齿，`packages/theme/src/sparkii.ts` 原值直接算）：

| 令牌对 | 浅色 | 深色 |
| --- | --- | --- |
| `primary` / `onPrimary`（启用） | `#16181C`/`#FFFFFF` = **17.77 : 1** | `#E8EAEE`/`#0A0B0D` = **16.35 : 1** |
| `disabledBg` / `textMuted`（禁用） | `#E9EBEE`/`#646A72` = **4.57 : 1** | `#212226`/`#8C8F94` = **4.90 : 1** |

需求里给的 5.46 / 5.72 是 `textMuted` 压在**画布/表面**上的数值（本仓库实测同值 5.46 / 5.72）；
禁用键的实际底是 `disabledBg`，所以落地值是 4.57 / 4.90（渲染后 4.44 / 4.77，差值来自描边抗锯齿）。
图标是 UI 图形（WCAG 1.4.11 要求 3 : 1），现在的余量足够"看得出那是一个发送键"。

**悬停 / 按下**

| 主题 | 静息（启用） | hover | 按下 | 禁用态 hover |
| --- | --- | --- | --- | --- |
| 浅色 | `rgb(22,24,28)` = `--color-primary` | `rgb(35,38,43)` = `--color-primaryHover` | `rgb(46,50,56)` = `--color-primaryActive` | `rgb(233,235,238)` = `--color-disabledBg`（不变） |
| 深色 | `rgb(232,234,238)` | `rgb(244,245,247)` | `rgb(255,255,255)` | `rgb(33,34,38)`（不变） |

修复前按下与悬停同色（都是 `primaryHover`）；禁用态的底一直是 `primary` 再整体 48% 减光
（不是 hover 变色，`hover:not(:disabled)` 本来就不命中），修复后禁用态底是 `disabledBg`，
悬停不再改变任何东西。

## 5. 截图（1280×800，1 倍像素）

`docs/memory-evidence/sendbtn-2026-12-04/`

- `after-radar-chat-light-disabled-1280x800.png` — 浅色 · 输入为空（禁用）
- `after-radar-chat-light-enabled-1280x800.png` — 浅色 · 输入有字（启用）
- `after-radar-chat-dark-disabled-1280x800.png` — 深色 · 输入为空（禁用）
- `after-radar-chat-dark-enabled-1280x800.png` — 深色 · 输入有字（启用）
- 同名的 `before-*` 四张是修复前对照（截图只差这颗键）。

复跑：`node docs/memory-evidence/sendbtn-2026-12-04/ui-probe.mjs --label after`
（渲染的是真实 `TenderRadarSurface` + 模拟 `window.sparkii` + `TenderRadarMockTransport`，
点"聊天"打开右侧面板；量像素用 2 倍像素单独一页，交付截图走 1 倍）。
`ui-probe-composer.mjs` 单独量共用件本身（雷达之外的四张面用同一份 CSS）。

## 6. 布局

composer 卡片 / 工具条 / 发送键的矩形在四个状态下与修复前**逐字节相同**
（键仍是 34×34、`border-radius: 50%`、`flex: none`）；`.ui-composer-card`、`.ui-composer-toolbar`、
`#radar-chat-panel` 均无横向溢出，`documentElement.scrollWidth === innerWidth`。
未改 `focus-visible`（仍是卡片 `box-shadow: 0 0 0 3px var(--color-controlFocusRing)` + 1px 强调边）。

## 7. 测试与 CI 基线

新增 `apps/desktop/test/composer-send-contrast.test.ts`（7 例）：

- 启用态：`.ui-composer-send` 声明 `background: var(--color-primary)` + `color: var(--color-onPrimary)`，块内无写死色值；
- hover = `primaryHover`、active = `primaryActive`；
- 禁用态：`disabledBg` + `textMuted`，且**不得**再出现 `opacity`；hover 规则带 `:not(:disabled)` 守卫；
- 两套主题的令牌对对比度 ≥ 4.5；
- 雷达重置：`color: inherit` / `opacity` 的裸 `button` 规则不得命中共用组件（必须带 `:where(:not([class*="ui-"]))`）；
- 雷达重置保持原特异性（`:where()` 而非 `:not()`，否则 `.btn.primary` 会输给它）。

这三条表面断言都是"先红后绿"：只回退 `radar.css` 的排除（把 `:where(:not(...))` 换成 `:not(...)`）
会红 3 例，只回退共用件的禁用令牌会红 2 例。

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | 通过（9 个 workspace project） |
| `pnpm lint` | 0 error / 40 warning（全部是既有 warning，本次文件不在其中） |
| `pnpm vitest run`（相关 11 个套件） | 180 / 180 通过 |
| `pnpm test`（全量） | 3692 通过 / 3 失败 / 19 skip |
| 同上，把本次 CSS 改动 stash 回 `48e4ac0` 重跑失败的那 3 个文件 | 同样 3 例失败 |

那 3 例与本次改动无关、在基线上同样失败，都是本机环境依赖：
`packages/agent-host/test/pi-runtime-pool-skill-isolation.test.ts`、`packages/agent-host/test/pi-sdk-host-tools.test.ts`
（需要构建好的 Pi 运行时）、`apps/desktop/test/memory-truth-probe-daemon.test.ts`（要起常驻子进程）。
`apps/desktop/test/windows-sandbox-spike.test.ts` 在本机偶发超时（未 `pnpm build:native-sandbox`），也与本次无关。
