# 招标雷达 · 产业动态行情带 + 顶部标题行删除（2026-12-04）

## 1. 改了什么

| 位置 | 内容 |
| --- | --- |
| `apps/desktop/agents/tender-radar/surface/components/radar-ticker.tsx:65` | 新组件 `Ticker`（行情式横向滚动带）：CSS animation 统一驱动、悬停/焦点/触摸/标签页隐藏暂停、reduced-motion 走静态 + 翻页、空数据占位、复制跑段 `aria-hidden tabindex=-1`、`status`/`badge` 挂在标签区 |
| `apps/desktop/agents/tender-radar/surface/radar.css:75` | ticker 样式：44px 单行定高、`--ticker-gap:56px`、mask 左右渐隐、`@keyframes tr-ticker`、`.ticker-status` 6px 状态点、`.ticker-pager` |
| `apps/desktop/agents/tender-radar/surface/index.tsx:904` | 用新 `Ticker`；**删除顶部 `已同步 + 招标雷达` 标题行**（原 `index.tsx:904` 的 `.radar-topbar`，样式原 `radar.css:72-79`）；同步健康降级为标签里的状态点，`演示数据` badge 保留在这条里 |
| `apps/desktop/agents/tender-radar/surface/components/radar-forms.tsx` | 移走旧 `Ticker`（静态 `overflow-x:auto` 横条），该文件只剩表单/抽屉/模态 |
| `apps/desktop/test/tender-radar-ticker.test.tsx` | 新增 9 条 jsdom 组件测试（reduced-motion 不跑、hover/focus/touch 暂停、空数据占位、复制跑段 aria-hidden、点击归属、同批数据不重建、视口宽时多复制、状态点/badge） |
| `apps/desktop/test/tender-radar-surface.test.tsx:148` | 新增 1 条 surface 级测试：`.radar-topbar`/`.topbar-center` 不再存在、状态点 `data-tone=ok` 且 `title=已同步`、`mock-badge` 仍在 ticker 标签里 |

数据获取、筛选、详情打开逻辑一行未动：`listNews()`（`index.tsx:251`）→ `setNews` → `<Ticker news={news} onOpen={setNewsItem} />` → 点条目仍走原来的 `ConfirmModal` 确认后开原文。

## 2. 实现要点

- 匀速：`--ticker-duration = 单份跑段宽度 / 50px·s⁻¹`，跑段宽度实测（`radar-ticker.tsx:84` `measure`）。长文本跑段更宽 ⇒ 时长自动更长，速度恒定。
- 接缝：每份 `.ticker-run` 内部 `gap:56px`，尾部再 `padding-right:56px`，位移正好等于一份跑段宽度 ⇒ 循环处首尾间距 == 条内间距，不跳帧。
- 数据刷新不跳：重建前用 `getComputedStyle(track).transform` 读回当前位移，换算成负 `animation-delay` 重新起跑（`radar-ticker.tsx:103`），不回到起点；同 id 批次（`signature`）压根不重建。
- 暂停：`data-paused` 一处切换，CSS `animation-play-state:paused` 生效，不每帧 setState。
- 视口宽时按需复制跑段（至少 2 份、最多 24 份），少资讯也不会只占一小段。
- 减弱动态：组件侧 `matchMedia('(prefers-reduced-motion: reduce)')` + CSS `@media` 双保险，渲染单份 + 左右翻页按钮，`overflow-x:auto` 但隐藏滚动条。

## 3. 测试

```
npx vitest run apps/desktop/test/tender-radar-ticker.test.tsx \
  apps/desktop/test/tender-radar-surface.test.tsx \
  apps/desktop/test/tender-radar-design-contract.test.ts \
  apps/desktop/test/tender-radar-polish.test.tsx            # 74 passed
npx vitest run apps/desktop/test/tender-radar-polish-round2.test.tsx \
  apps/desktop/test/tender-radar-detail-level.test.tsx \
  apps/desktop/test/tender-radar-send-feedback.test.tsx \
  apps/desktop/test/tender-radar-model.test.ts              # 47 passed
npx vitest run apps/desktop/test/tender-radar-attachments.test.ts \
  apps/desktop/test/tender-radar-local-actions.test.ts \
  apps/desktop/test/tender-radar-local-tools.test.ts \
  apps/desktop/test/tender-radar-profile.test.ts            # 40 passed
npx vitest run apps/desktop/test/tender-radar-send-guard.test.ts \
  apps/desktop/test/tender-radar-tools.test.ts              # 79 passed
pnpm -r --if-present run typecheck                          # desktop + ui 均 Done
```

## 4. 真机证据

两条路径，都是仓库既有方法：

1. **真应用**（`app-probe-ticker.mjs`）：`pnpm build:renderer && node scripts/build-main.mjs` 后由 Playwright 启动 `dist-electron/main/index.js`，点 `agent-card-tender-radar` 进招标雷达；二次启动前把 `<dataDir>/external-services/tender-radar.json` 写成 `{"mode":"mock"}`（与 设置 → 外部服务 切「演示数据」同一份配置），于是真应用里有资讯在跑。
2. **组件级**（`ui-probe-ticker.mjs`）：真实 `Ticker` + 真实 `radar.css` + `@sparkii/theme` 令牌，在真 Chrome 里量长文本、接缝、reduced-motion、空数据、1024。

### 实测（`app-probe.json` / `probe-ticker.json`）

| 验收线 | 实测 |
| --- | --- |
| 匀速 40–60 px/s | 真应用 −50.0 / −50.8 px/s（浅/深）；组件 12 条长资讯 −50.0 / −50.8 / 1024 窗 −51.0 px/s |
| 长文本按长度拉长 | 跑段 5099px ⇒ duration 101.98s；真应用 147px ⇒ 2.94s（都 = 宽度 / 50） |
| 滚动可读性 | 真应用 10 帧 × 800ms 连续采样（7.77s，跨 3 次接缝），每帧左移 ≈43 px，回卷那一帧按 distance 归位 |
| 接缝间距 48–64px | `seamGap = 56`，条内 `itemGap = 56`（相等 ⇒ 不跳帧）；8 帧轨迹单调左移，跨接缝那一帧按 distance 回卷 |
| 悬停暂停 | 真应用 `data-paused=true`、`playState=paused`、1s 位移 0.00px；移开恢复 −50.8 px/s |
| 键盘 focus 暂停 | 组件级 `focus` ⇒ paused=true，`blur` ⇒ false |
| 点击仍可点 | 组件级滚动中点击第一条 ⇒ `window.__opened=n1`（浅/深都验）；可聚焦按钮仍只有 12 个，复制段 12 个 `span[aria-hidden][tabindex=-1]` |
| reduced-motion | `animation-count=0`、`animating=null`、单份跑段、2 个翻页按钮，点「下一条」`scrollLeft 0 → 835` |
| 高度恒定 | 空数据 / 1 条 / 12 条 / 浅色 / 深色 / 1024 全为 **44px**；空数据显示「暂无动态」，正文区紧随其后（contentTop 108 = ticker 64 + 44） |
| 边缘渐隐 | `mask-image: linear-gradient(to right, transparent 0, #000 18px, #000 calc(100% - 18px), transparent 100%)`，只用透明过渡，不写颜色 |
| 令牌 | ticker 底色 = `--color-surfaceSubtle`（浅 `#F7F8FA` / 深 `#15161A`），条目 `--color-textSecondary`（`#4E545C` / `#A6A9AE`），类目 `--color-primaryText`（`#2563EB` / `#7FA6FF`），底边 = `--color-border` |
| 无滚动条 / 无横向溢出 | 正常态 `overflow-x:0`；`document.scrollWidth - clientWidth = 0`（1280 与 1024） |
| 删标题行后布局 | ticker 顶部 **110px → 64px**（正好等于被删那行的 `46px`），正文上移同样 46px，不留吸顶空白（64px = 壳层 48px 顶栏 + 16px 标准内边距，未改壳层） |
| 其它智能体 | 切到通用对话：`.radar-topbar` 不存在、`.chat-surface-head` 正常显示「新对话 标准」——本改只在 tender-radar 作用域 |

### 文件

- `app-radar-ticker-{light,dark}-1280x800.png`：删标题行 + 有资讯的整窗（浅/深）。
- `app-radar-ticker-{light,dark}-frame-01..08.png`：连续 8 帧（350ms 间隔）证明在滚动。
- `app-radar-ticker-light-film-01..10.png`：6–10 秒口径的连续采样（10 帧 × 800ms ≈ 7.8s，跨多次接缝）。
- `before-app-radar-ticker-{light,dark}-1280x800.png`、`before-app-radar-ticker-1024x800.png`：删标题行前的同机位截图（含 `已同步 + 招标雷达` 行）。
- `app-radar-ticker-empty-{light,dark}-1280x800.png`：未配置服务时的占位态。
- `app-radar-ticker-1024x800.png`、`app-other-agent-general-1280x800.png`。
- `probe-ticker-{light,dark}-1280x800.png`、`probe-ticker-{light,dark}-frame-01..08.png`、`probe-ticker-reduced-1280x800.png`、`probe-ticker-empty-{light,dark}-1280x800.png`、`probe-ticker-1024x800.png`。
- `before-app-probe.json` / `app-probe.json` / `probe-ticker.json`：上面每个数字的原始记录。

### 复现

```
cd apps/desktop && pnpm build:renderer && node scripts/build-main.mjs && cd ../..
node docs/memory-evidence/radar-ticker-2026-12-04/app-probe-ticker.mjs
node docs/memory-evidence/radar-ticker-2026-12-04/ui-probe-ticker.mjs
```

## 5. 视觉第二轮（同分支追加）

owner 逐张看截图后提的五处边缘处理：跑段 lead padding（t=0 第一条完整）、渐隐 18→48px、
标签格不透明底 + 柔投影（文字消失在格下）、深色带子升一档底色 + 上下 1px 双框、
空态右侧渐隐到透明。逐条实测数字与 1440/1024 浅深截图、reduced-motion、空态截图见
[`round2/README.md`](round2/README.md)。
