# 白屏兜底 UI：两套主题视觉验收（2026-12-02）

对应 PR #89（`fix/desktop: 切换智能体不再整屏白/黑`）。本文件只记录**新加兜底 UI** 的
截图、量尺与对比度；不改任何产品代码。

## 触发方式（可复现）

临时在 surface / App 里注入一个 `throw`，构建 renderer 后用 Playwright 驱动真 Electron
窗口，取 1280×800（`screenshot({ scale: 'css' })`）：

```ts
// 帧级：apps/desktop/agents/general/surface/index.tsx 组件首行
throw new Error('blank-screen diag probe (surface)');
// 整屏：apps/desktop/src/App.tsx AppShell return 之前
throw new Error('blank-screen diag probe (root)');
```

深/浅主题通过账号抽屉的三段控件切换（整屏兜底时 Shell 不存在，则写
`localStorage['sparkii-theme']` 后 reload）。**截图完成后注入代码已全部还原**，最终分支里
没有 probe。

## 1. 截图

### 帧级兜底 `SurfaceBoundary`（壳层保留）

| 浅色 | 深色 |
|---|---|
| ![帧级兜底 浅色](shots/2026-12-02-blank-screen-fallback/surface-fallback-light-1280x800.png) | ![帧级兜底 深色](shots/2026-12-02-blank-screen-fallback/surface-fallback-dark-1280x800.png) |

完整文案：标题「这个页面加载失败」；提示「可以点重试；如果反复失败，请重新加载窗口。」；
按钮「重试」。

### 整屏兜底 `RootErrorBoundary`

| 浅色 | 深色 |
|---|---|
| ![整屏兜底 浅色](shots/2026-12-02-blank-screen-fallback/root-fallback-light-1280x800.png) | ![整屏兜底 深色](shots/2026-12-02-blank-screen-fallback/root-fallback-dark-1280x800.png) |

完整文案：标题「界面加载失败」；说明「当前页面没能渲染出来。可以先重试；如果还是空白，
请重新加载。」；按钮「重新加载」「重试」。截图里的 `blank-screen diag probe (root)` 是注入
probe 的原始错误，用于证明触发来源。

### 焦点环与 1024 布局（补充证据）

| 帧级焦点 · 浅色 | 帧级焦点 · 深色 |
|---|---|
| ![帧级焦点 浅色](shots/2026-12-02-blank-screen-fallback/surface-fallback-light-focus-1280x800.png) | ![帧级焦点 深色](shots/2026-12-02-blank-screen-fallback/surface-fallback-dark-focus-1280x800.png) |

| 1024 · 浅色 | 1024 · 深色 |
|---|---|
| ![1024 浅色](shots/2026-12-02-blank-screen-fallback/surface-fallback-light-1024x800-layout.png) | ![1024 深色](shots/2026-12-02-blank-screen-fallback/surface-fallback-dark-1024x800-layout.png) |

## 2. 量尺与对比度

对比度 = WCAG 相对亮度比。背景不是用 token 反推，而是**从 1280×800 截图里取兜底条的
实际像素**（条左侧 padding 内 5×5 平均）；前景取运行中 `getComputedStyle` 的颜色。
CSS 合成值同时列出，二者一致（浅色 237 vs 238 为四舍五入差）。

### 帧级兜底条（`--color-risk` / `--color-textSecondary` on `--color-riskBg`）

| 主题 | 元素 | 前景（实测） | 条背景（截图取样） | 对比度 |
|---|---|---|---|---|
| 深色 | 标题「这个页面加载失败」 | `rgb(229, 115, 115)` `--color-risk` | `rgb(40, 24, 25)` | **5.69 : 1** |
| 深色 | 提示文案 | `rgb(166, 169, 174)` `--color-textSecondary` | `rgb(40, 24, 25)` | **7.21 : 1** |
| 浅色 | 标题「这个页面加载失败」 | `rgb(185, 28, 28)` `--color-risk` | `rgb(238, 226, 228)` | **5.12 : 1** |
| 浅色 | 提示文案 | `rgb(78, 84, 92)` `--color-textSecondary` | `rgb(238, 226, 228)` | **6.06 : 1** |

两项在浅 / 深下都 ≥ 4.5:1（WCAG AA 正文）。条背景合成值：深色
`rgba(229,115,115,.14)` over `--color-bg` = `rgb(40,24,25)`；浅色
`rgba(185,28,28,.08)` over `--color-bg` = `rgb(237,226,228)`。

### 整屏兜底卡片（补充）

| 主题 | 元素 | 前景 | 卡片背景（截图取样） | 对比度 |
|---|---|---|---|---|
| 深色 | 标题「界面加载失败」 | `rgb(237, 239, 242)` | `rgb(18, 19, 22)` | **16.13 : 1** |
| 深色 | 说明文案 | `rgb(166, 169, 174)` | `rgb(18, 19, 22)` | **7.88 : 1** |
| 浅色 | 标题「界面加载失败」 | `rgb(20, 22, 26)` | `rgb(255, 255, 255)` | **18.11 : 1** |
| 浅色 | 说明文案 | `rgb(78, 84, 92)` | `rgb(255, 255, 255)` | **7.65 : 1** |

## 3. 「重试」可点 + 焦点环

用键盘 Tab 把焦点送到「重试」后测量（`border-color` 有 120ms 过渡，已等待到位）：

| 主题 | `:focus-visible` | 焦点环 `box-shadow` | 边框 `border-color` |
|---|---|---|---|
| 深色 | `true` | `0 0 0 3px rgba(127, 166, 255, .18)` | `rgb(127, 166, 255)` `--color-primaryText` |
| 浅色 | `true` | `0 0 0 3px rgba(37, 99, 235, .45)` | `rgb(37, 99, 235)` `--color-primaryText` |

两套主题都满足契约的「3px 环 + 1px 强调边」。真实鼠标点击（Playwright hit-test，不是
`dispatchEvent`）在两种主题下都成功：按钮 `visible=true`、`enabled=true`，每次点击产生
一条 `[sparkii:diag] surface-retry`；因为注入的 surface 仍然抛错，兜底条按预期重新出现，
外壳保持可用。整屏兜底的「重试」同样可点（`app-retry` 计数 +1 并重新落回兜底），
「重新加载」`visible=true`、`enabled=true`。

## 4. 布局：兜底条不撑破帧

在 1280 与 1024 两个宽度、浅深两套主题下各量一次。帧区域 = `SurfaceBoundary` 所在的
agent frame 容器。

| 宽度 | 主题 | 帧 `clientWidth / scrollWidth` | 兜底条 `client / scroll` | 文档 `client / scroll` | 结论 |
|---|---|---|---|---|---|
| 1280 | 深色 | 990 / 990 | 964 / 964 | 1280 / 1280 | ✅ |
| 1280 | 浅色 | 990 / 990 | 964 / 964 | 1280 / 1280 | ✅ |
| 1024 | 深色 | 790 / 790 | 764 / 764 | 1024 / 1024 | ✅ |
| 1024 | 浅色 | 790 / 790 | 764 / 764 | 1024 / 1024 | ✅ |

两个宽度下标题 / 提示各自只有一行（rect 19.5px / 18px），完整落在条内，没有被裁剪；
按钮在条右侧、没有换行或溢出。

## 5. 结论

- 4 张要求的 1280×800 截图（帧级 / 整屏 × 浅 / 深）均已生成，文案完整可见。
- 帧级兜底条标题与提示在浅 / 深下对比度为 5.12–7.21:1，均过 AA。
- 「重试」在浅 / 深下都可点，焦点环 3px + 1px 强调边可见。
- 1280 与 1024 下帧区域均无横向溢出（`scrollWidth == clientWidth`）。
- 没有改布局、配色或既有文案；新增 UI 仅两处兜底提示。
