# 视觉第二轮 · 四处边缘处理（2026-12-04）

对应 owner 逐张看截图后的五条：左端半个字、渐隐太窄、文字骑在分隔线上、深色带子不成立、
空态像空槽。数据源 / 点击 / reduced-motion 翻页 / 44px 定高 / 56px 接缝都没动。

## 改了什么（都在 `apps/desktop/agents/tender-radar/surface/radar.css`）

| # | 处理 | 落点 |
| --- | --- | --- |
| 1 | 跑段左端加 **lead padding 48px**（= 渐隐宽），尾部从 56 收到 8，`8 + 48 = 56` 仍是接缝间距 ⇒ t=0 与 reduced-motion 静态时第一条完整可见，接缝数字不变 | `.ticker-run`（`padding-left:var(--ticker-fade)` / `padding-right:calc(var(--ticker-gap) - var(--ticker-fade))`） |
| 2 | 两侧渐隐 18px → **48px**（约 3 个字），mask 的 stop 跟着 `--ticker-fade` 走；mask 是 alpha 通道，深色同样生效 | `.ticker-viewport` 的 `mask-image` |
| 3 | 标签格改**不透明底 + 右侧柔投影**：文字消失在标签格下面，不再贴着 1px 分隔线露半个字；投影也走令牌（浅色 `--text` 30%，深色 `--bg` 92%） | `.ticker-label` |
| 4 | 带子**上下各 1px `--color-border`**，并把深色带子底色升一档到 `--surface-3`（#212226，画布 #09090A）——深色下读得出「一条 44px 的带」 | `.ticker` / `--ticker-bg` |
| 5 | 空态时整条从 45% 处**渐隐到透明**（97% 全透明），上下边框一起淡出：带子在、暂时没内容，而不是一条空槽；高度仍 44px | `.ticker[data-empty="true"]` |

## 实测（真应用 1440×900 / 1024×800，`app-probe.json`）

| 验收点 | 实测 |
| --- | --- |
| t=0 第一条完整可见（1440 浅/深） | 标签格右边 424.67px、第一条左边 472.67px ⇒ lead **48.00px** = 渐隐宽，判据 `left >= 标签格右边 + 48` **成立** |
| t=0（1024 浅/深） | 标签右 368.67 → 第一条 416.67，lead **48.00px**，成立 |
| t=0（reduced-motion 1440） | 同上 48.00px，且 `runs=1`、`pager=2`、无动画 |
| 渐隐宽度 | `mask-image: linear-gradient(to right, transparent 0, #000 48px, #000 calc(100% - 48px), transparent 100%)`，浅/深 1440、1024 全一致 |
| 标签格盖住文字 | `background = 带子底色`，`box-shadow: 10px 0 12px -10px`，浅色 rgba(20,22,26,.30)、深色 rgba(9,9,10,.92)，`z-index:1` |
| 深色带子成立 | 带子 `rgb(33,34,38)`（#212226）对画布 `#09090A`；上/下边框各 1px（150% 缩放下 snap 成 0.667 CSS px = 1 物理像素），色 rgba(255,255,255,.07) |
| 空态右侧渐隐 | 空态整条像素采样（1.5 DPR，1725px 宽）：深色 45% 处 `33,34,38` → 60% `27,27,30` → 75% `19,19,22` → 90% `12,13,14` → 99% `9,9,10`（= 画布色）；浅色 `247,248,250` → `242,243,245`（= 画布色），是渐变不是硬边 |
| 高度 | 空态/有资讯/1440/1024/浅/深/reduced **全部 44.00px**，`docOverflow=0` |
| 滚动没被动到 | −50.8 / −50.0 px/s；8 帧连续帧单调左移；hover 暂停 1s 位移 0.00px，移开恢复 −50.8 px/s |
| 接缝没被动到 | 组件级 `seamGap=56`、`itemGap=56`、跑段宽 5099.11px（= 改前），因此 duration 仍 101.98s |

## 文件

- `round2-app-ticker-{light,dark}-1440x900.png`：浅/深 1440 整窗。
- `round2-app-ticker-{light,dark}-1024x800.png`：浅/深 1024 窄窗。
- `round2-app-ticker-reduced-1440x900.png`：reduced-motion（静态 + 翻页按钮）。
- `round2-app-empty-{light,dark}-1440x900.png`：空态（带子还在、右半渐隐）。
- `round2-app-ticker-light-frame-01..08.png`：连续 8 帧（350ms）。
- `round2-probe-ticker-*`：组件级同款（1280 / 1024 / reduced / 空态 / 连续帧），用来钉接缝与速度不变。
- `app-probe.json`、`probe-ticker.json`：上面每个数字的原始记录。

## 复现

```
cd apps/desktop && pnpm build:renderer && cd ../..
node docs/memory-evidence/radar-ticker-2026-12-04/round2/app-probe-ticker.mjs
node docs/memory-evidence/radar-ticker-2026-12-04/round2/ui-probe-ticker.mjs
```

注：截图按 Windows 150% 缩放取的是 1.5 DPR 物理像素（1440 逻辑窗 → 整图 2160 宽），逻辑尺寸见文件名。
