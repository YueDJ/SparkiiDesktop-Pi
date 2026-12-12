# 招标雷达 · 聊天面板 2b：头部重构 + 上下文切换

item 201 的第二个提交。只做头部与上下文（宽 / 三态锁 / chip 下拉 / `contextMode` 进快照）；
新对话与历史留给 2c（面板里没有 `＋`，也没有历史入口占位）。

- base：`main` @ `b8fcc6e7`（`docs(tender-radar): prove what the floating card actually covers`）。
- 分支：`YueDJ/chat-panel-2b`，PR（见 worker 报告里的链接）。

## 改了什么

| 文件 | 改动 |
| --- | --- |
| `apps/desktop/agents/tender-radar/surface/index.tsx` | 头部两种布局（一行 / 两行，`data-layout`）；卡片宽度实测（`ResizeObserver`，`CHAT_TWO_ROW_MIN_WIDTH = 520`）；`contextMode` 状态与切换（插界面分隔行）；`privacyAnnounce` 的 `aria-live` 播报；`openPrivacyDetail`（窄卡片开浮层、宽卡片把焦点送进第二行的开关）；`view.snapshot` 带上 `contextMode` 并加进依赖（切换立即重推） |
| `…/components/privacy-lock.tsx`（新） | 三态锁：`privacyLockShape` / 两份 SVG 路径 / `privacyLockLabel` / `privacyLockTitle` / `privacyAnnouncement` |
| `…/components/context-chip.tsx`（新） | 上下文 chip + 三项下拉：打开焦点进第一项、上下键移动、Esc（`isComposing` 守卫）+ 点外部关闭并把焦点还给 chip |
| `…/components/chat-head-menu.tsx`（新） | 锁 / ⋯ 的浮层：从锁进来时焦点落在第一个开关上；Esc（`isComposing` 守卫）关闭并归还焦点；Tab 环 |
| `…/components/radar-chat-surface.tsx` | 新可选 prop `contextMarkers`：按 `afterEntryId` 在消息流里插一行界面分隔（**不是 SessionEntry**） |
| `apps/desktop/agents/bid-writing/surface/standard-chat-bid.tsx` | 同一份 `contextMarkers`（`chat-surface-parity.test.ts` 要求两份副本逐字一致；bid 不传这个 prop，行为不变） |
| `…/surface/model.ts` | `ContextMode` / `contextOptions` / `summarizeFilters` / `contextSwitchNote`；`buildViewSnapshot` 的 `contextMode`：`none` 时推空内容而不是停推 |
| `…/surface/radar.css` | 卡片宽度两档（`@container (min-width:900px)` → 420，基础 `width:96%` 且没有 `max-width` 上限）；头部行 / 分节 / chip / 下拉 / 浮层 / 分隔行样式；三态锁的锁体与锁梁（颜色只做辅助） |
| `apps/desktop/electron/main/tender-radar-view-snapshot.ts` | `SanitizedViewSnapshot.contextMode`；`none` 时主进程自己把行、选中项、筛选扔掉（不信渲染进程的自述），计数与 `ui`/`privacy` 照留 |
| `apps/desktop/test/tender-radar-chat-panel.test.tsx` | 样式契约改成新宽度规则 + 「两行断点看卡片宽度」的守卫 |
| `apps/desktop/test/tender-radar-context-switching.test.tsx`（新） | 12 条：三态锁形状 / aria-label / title / 播报 / 焦点 / 布局两档 / ⋯ 内容 / chip 三项 / 分隔行不进 prompt 不进快照 / IME Esc / 上下键 / `contextMode:none` 的快照与心跳 |
| `apps/desktop/test/tender-radar-context-mode.test.ts`（新） | 10 条：筛选摘要、chip 文案、`buildViewSnapshot` 的 `none`、主进程消毒的 `none` 与旧快照兼容 |
| `docs/superpowers/reports/shots/2026-12-12-chat-panel-2b/` | 真机证据：`evidence.mjs`、`evidence.json`、10 张截图（含三态锁放大图） |

净范围：`git diff --stat` = 7 改 + 5 新（含测试与证据），没有碰 `packages/ui/src/patterns/keys.ts`、
`radar-forms` / `radar-list` / `radar-toast` 的键盘守卫、`ensureSession` / `restoreFrame` /
`readSessionFlags` / `adoptionPrivacy`。

## 三个实现决定（PR 描述里也写了）

### 1. 宽度规则：≥900 固定 420，<900 是 96% 且不再受 420 上限

```css
.chat-panel { width:96%; }                                  /* 窄档：96%，没有 max-width */
@container (min-width:900px) { .chat-panel { width:420px; } } /* 宽档：固定 420 */
```

断点量的是**表面容器**（`.tender-radar`），不是窗口：窗口 1200 时容器 910 → 卡片 420；
窗口 1100 时容器 866 → 卡片 831。旧写法 `width:420px; max-width:96%` 也能凑出类似结果，
但那是“两个上限互相压”，说不清哪条生效；现在两档不叠加。

### 2. 两行断点按卡片实际宽度（≥520），不是窗口

卡片宽度本身跟着窗口走（≥900 固定 420、<900 是 96%），所以“按窗口断”会出现 520 宽的卡片里
挤两行控件；按卡片断才是“头部放不放得下”的那个问题。代价是断点不单调：
窗口 1920 → 卡片 420 → **一行**；窗口 1100 → 卡片 831 → **两行**；窗口 700 → 卡片 447 → **一行**。
真机扫描（下）就是这个形状，符合“按卡片”。

用 `ResizeObserver` 在 React 里断而不是 CSS `@container`：一行与两行的**控件集合不同**
（窄卡片：chip · 锁 · ⋯；宽卡片：chip + 第二行两个开关，锁与 ⋯ 都不渲染）。
CSS 藏一份会出现两个同名开关（读屏、`getByRole` 都会撞车），所以只渲染一份。
量不到宽度时（jsdom / 无 `ResizeObserver`）按两行画：宁可多一行，也不把隐私开关藏进没人打开的浮层。

两种布局的控件集合：

| 布局 | 第一行 | 第二行 |
| --- | --- | --- |
| 卡片 <520（一行） | `对话` · chip（flex:1）· 三态锁 · `⋯` · `×` | 无（详情级别与两个开关在锁 / `⋯` 的浮层里） |
| 卡片 ≥520（两行） | `对话` · chip（flex:1）· `×` | 详情级别 + 隐私明细（两个开关） |

**同一个功能只留一个入口**：两行布局的第二行本身就是设置区，所以那里不渲染 `⋯`，也不渲染锁；
一行布局没有第二行，`⋯` 与锁才是唯一入口（2c 的历史与新对话也会落在这个 `⋯` 里）。
菜单不是收纳箱——它是“空间不够时的降级”，空间够时设置就该摊开在第二行。

第二行那行说明文字的两条硬约束（上一版在这里被截断在半句）：

- **界面上不摆半句话**：两行布局的第二行只放控件，不摆说明段落；完整说明在
  `aria-describedby` 指向的一条 `.ui-sr-only` 里（读屏拿全文），并且每个开关的 `title`
  各自写清“关掉它之后会怎样”。文案**一字不删**，隐藏说明与浮层里显示的是同一个字符串。
- 浮层（一行布局）里有换行空间：同一个字符串直接显示出来、换行，不 ellipsis。

### 3. `contextMode: 'none'` 是“推空内容”，不是“停推”

`view.snapshot` 有 10 分钟 TTL。停推的话 TTL 一过 `radar.view.get` 就是“没有快照”，模型分不清
**“用户不想给上下文”**和**“面板状态拿不到”**。所以 `none` 照常心跳，只是：

- `visible: []`、`selected: null`、`filters: {}`、`hiddenPrivateItems: 0`（行与筛选都是内容）；
- 保留 `contextMode: 'none'`、`counts`、`ui`、`privacy`（状态不是内容）。

主进程也照这个口径再做一遍（纵深防御）：`contextMode === 'none'` 时自己清空行与选中项，
不信渲染进程“我已经清空了”的自述；缺这个字段的旧快照按 `'list'` 读。

## 三态锁的三种形状

| 两个开关 | 锁体 + 锁梁 | `aria-label` |
| --- | --- | --- |
| 都关 | `M5 10h14v10H5V10Z` + `M8 10V7a4 4 0 0 1 8 0v3`（两条腿都落到锁体） | 私有数据未进模型 · 个人上下文关闭 |
| 只开商机 | 同一锁体 + `M8 10V7a4 4 0 0 1 8 0`（右侧锁腿缺一段 → 缺口） | 私有数据可进模型 · 个人上下文关闭 |
| 都开 | `M5 12h14v8H5V12Z`（锁体矮一截）+ `M8 6V5a4 4 0 0 1 8 0v1`（锁梁整体抬起，与锁体分离） | 私有数据可进模型 · 个人上下文开启 |

颜色只是辅助（关=正文色、半开=琥珀、开=主色）：`tender-radar-context-switching.test.tsx` 断言的是
三条 `d` 的**几何**差异（含/不含右腿、锁梁与锁体的间距、锁体高度），不是 class 或颜色。
`title` 写两个开关的具体值（`我的商机进入模型：开 · 个人上下文：关`），不写“部分开启”。
状态变化时 `aria-live="polite"` 播报一次（`个人上下文已关闭`）。

## 上下文 chip

三项：`当前商机：<标题>` / `当前列表：<N 条 · 筛选摘要>` / `不带上下文`。
没打开商机时「当前商机」是禁用项（宁缺一个禁用项，也不要选完什么都不发生的空项）。
切换**不清空对话、不改写已发生的对话**：在消息流里插一行界面分隔
（`不带上下文 · 从下一条消息起生效`），从下一条消息起生效。
分隔行不是 `SessionEntry`：不落库、不进 `promptSession`、也不进快照 —— 测试用 mock 把
`promptSession` / `agentDataWrite` / `connectorLocalAction` 的调用记录整体串起来断言它一次都没出现。

## 真机（Electron + CDP，playwright `_electron`，mock 连接器）

窗口扫描（高度 900；容器 = `.tender-radar` 宽，卡片宽 = 面板盒宽）：

| 窗口 | 容器 | 卡片 | 布局 | 头部行数 | 锁 | 第二行开关 |
| --- | --- | --- | --- | --- | --- | --- |
| 400×900 | 265 | 254 | 一行 | 1 | closed | 0 |
| 480×900 | 265 | 254 | 一行 | 1 | closed | 0 |
| 560×900 | 326 | 313 | 一行 | 1 | closed | 0 |
| 700×900 | 466 | 447 | 一行 | 1 | closed | 0 |
| 800×900 | 566 | 543 | 两行 | 2 | — | 2 |
| 899×900 | 665 | 638 | 两行 | 2 | — | 2 |
| 901×900 | 667 | 640 | 两行 | 2 | — | 2 |
| 1000×900 | 766 | 735 | 两行 | 2 | — | 2 |
| 1100×900 | 866 | 831 | 两行 | 2 | — | 2 |
| 1200×900 | 910 | 420 | 一行 | 1 | closed | 0 |
| 1920×900 | 1630 | 420 | 一行 | 1 | closed | 0 |

每一档的七条断言（`evidence.json` 的 `checks`）全为 true：卡片宽度符合规则、布局符合卡片宽度、
行数符合布局、两行时 `settingsY > titleY`（真的叠了两行）、控件集合符合布局、
`⋯` 与布局一致（两行没有、一行有）、第二行说明文字没有被截断的文字（`clippedInSettings: []`，
完整说明在 `aria-describedby` 的隐藏说明里）。

两档截图：

- 一行：`shots/2026-12-12-chat-panel-2b/one-row-1920-card420.png`（窗口 1920 / 卡片 420）
- 两行：`shots/2026-12-12-chat-panel-2b/two-row-899-card638.png`（窗口 899 / 卡片 638）
- 窄卡片：`shots/2026-12-12-chat-panel-2b/narrow-400-card254.png`（窗口 400 / 卡片 254）
- 三态锁放大 5 倍：`lock-zoom-closed.png` / `lock-zoom-half.png` / `lock-zoom-open.png`
- 其它：`one-row-chip-menu.png`（下拉三项）、`one-row-context-divider.png`（分隔行）、
  `narrow-privacy-menu.png`（点锁 → 隐私明细，焦点在第一个开关）、`two-row-privacy-on.png`（播报）

其它实测数字：

- chip 截断：卡片 420 时 chip 盒 213，`当前商机：[演示] 某写字楼商用净水租赁` 真的溢出
  （`scrollWidth > clientWidth`），`title` / `aria-label` 里是全名。
- chip 下拉：打开后 `activeElement` 是第一条可用项（`role=menuitemradio`、`data-mode=list`，
  第一项禁用时不抢焦点）；Esc 关下拉 → 焦点回 chip、面板仍开着（`escapeKeptPanelOpen: true`）。
- 点锁：窄卡片（卡片 254）开浮层，`activeElement` 是 `data-privacy-switch="privateModelAllowed"`；
  Esc 后焦点回锁。
- 取真实状态切片：锁在三种状态下的 `d` 分别是上面表格里的三条（含 `body` 的高度差），
  `aria-live` 文本依次是 `我的商机进入模型已关闭` / `我的商机进入模型已开启` / `个人上下文已开启`。

## 测试

本机（Node 26）跑绿的命令与结果：

```powershell
pnpm exec vitest run --no-file-parallelism apps/desktop/test/tender-radar apps/desktop/test/chat-surface-parity.test.ts
# Test Files 23 passed (23) / Tests 327 passed (327)
```

新增 / 改动的用例：

`tender-radar-context-switching.test.tsx`（12）

1. 三态锁：三种形状真的不同（闭合含右腿 / 半开缺右腿 / 打开锁梁抬起 + 锁体矮一截）
2. 点锁 → 隐私明细展开，`document.activeElement` 是第一个开关
3. `aria-label` 与 `title` 写出两个开关的实际值；状态变化触发 `aria-live` 文本
4. 隐私浮层里 Esc 关闭并归还焦点；`isComposing: true` / `keyCode: 229` 不关闭且不关面板
5. 卡片 <520：一行、行数 1、锁 + ⋯ 在、开关不在 DOM
6. 卡片 ≥520：两行、行数 2、第二行是详情级别 + 两个开关、锁与 ⋯ 都不渲染
7. 量不到宽度时按两行画（开关不被藏进浮层）
8. ⋯ 菜单放详情级别 + 隐私明细（两个开关 + 说明文字），且没有历史 / 新建入口
9. 两行布局界面上不摆半句话：完整说明进 `title` 与 `aria-describedby`，一字不删
9. chip 三项可选中；选中后消息流出分隔行；分隔行不进 prompt / 不进快照 / 不进任何本地写入
10. chip 下拉 Esc（含 IME 组字）+ 焦点归还
11. 上下键移动焦点
12. `contextMode: 'none'` 的快照：`selected === null`、`visible` 为空、`filters` 为空、`counts` 在，
    且 60 秒心跳仍然上报（截 `setInterval(60_000)` 回调后手动触发，断言又推了一次 `contextMode: 'none'`）

`tender-radar-context-mode.test.ts`（10）：筛选摘要（含联系方式抹除）、chip 三项文案、
`buildViewSnapshot` 的 `tender` / `none`、主进程 `sanitizeViewSnapshot` 的 `none`（渲染进程多塞行也照样清掉）、
旧快照缺字段按 `list` 读。

`tender-radar-chat-panel.test.tsx`（样式契约改了 1 条、新增 1 条）：宽度两档 + 没有 `max-width`、
头部两行断点不在 CSS 里按窗口断。

## 已知取舍 / 与任务书的偏差

1. **两行布局没有锁，也没有 `⋯`。** 第二行里两个开关已经把状态说得比锁更清楚，`⋯` 里的东西也
   已经全部在第二行——同一个功能两个入口是重复（owner 早先定过“同一功能只留一个入口”）。
   所以两行时没有“点锁”“点 ⋯”这两个动作；这两条路径在窄卡片里测。
2. 历史 / 新对话留给 2c：`⋯`（只在一行布局）里现在只有详情级别与隐私明细，没有 `＋`、没有历史入口占位。
3. `standard-chat-bid.tsx` 跟着改了同一段（`chat-surface-parity.test.ts` 要求两份副本逐字一致）。
   bid 不传 `contextMarkers`，行为不变；这是“FORKED 副本同步”的既定做法。
4. 本机 Node 26 的 `localStorage` 坑已由 main 的 `test/fixtures/memory-storage.ts` 解决
   （Node 26 把 `localStorage` 注册成实验性全局，jsdom 就不再铺自己那份）；本分支的两份新测试
   都走 `installMemoryStorage()`，所以不需要任何 `NODE_OPTIONS`。
5. 与本题无关、在 `main` 上就红的既有用例（未在本次范围内修）：`surface-token-drift`（3）、
   `bid-writing-polish-styles`（1）、`figure-inner-title`（1）、`packages/agent-host` 的两条运行时用例、
   `document-read` 的原生 docx 一条。均已用 `git stash` 在 base 上复现。
