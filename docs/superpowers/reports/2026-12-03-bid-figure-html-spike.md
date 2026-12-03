# 结构图 HTML+CSS 模板 — 真机验收报告

分支 `YueDJ/figure-html-templates`（rebase 到 `main` @ `873f27c`，其中版心口径已改为 **577px / 1803px**——本模块只读 `FIGURE_BODY_WIDTH_PX` / `FIGURE_TARGET_WIDTH_PX`，没有任何硬编码的宽度）。
同一份 JSON 结构（nodes / edges / group / type），渲染物从 `toSvg()` 换成 `toHtml()`：

- 节点宽度按内容权重分配（`flex-grow`），单节点行按自然宽度居中（`width:min(100%, 自然宽)`），
  长中文标签由浏览器折行（`white-space:normal` + `overflow-wrap:anywhere`），没有任何固定节点宽；
- 连线用 CSS 形状画（层间连接件 `::before` 竖线 + `::after` 三角，时序图横线 + 三角），
  HTML 里不排一个字的 SVG；说明文字是绝对定位的普通文本块，不压箭头；
- 布局盒宽固定 **577 逻辑 px**（`FIGURE_BODY_WIDTH_PX`），高由内容算出（整数行高 17/15/18px，
  所以高度可推算）；目标像素宽仍是 **1803**（`htmlRenderTarget().scale = 1803/577 = 3.124783`）。

## 样本图（绝对路径，全部 1803px 宽）

| 样本 | 布局盒 | 出图 | 说明 |
|---|---|---|---|
| C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/selkie/spike/figure-html/out/arch-tb.png | 577×420 | 1803×1312 | architecture × TB，4 层分组 + 层间箭头标签 |
| C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/selkie/spike/figure-html/out/arch-lr.png | 577×297 | 1803×928 | architecture × LR（标签竖排） |
| C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/selkie/spike/figure-html/out/topology.png | 577×435 | 1803×1359 | 网络拓扑，4 段分组（出口/安全/核心/接入） |
| C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/selkie/spike/figure-html/out/flowchart.png | 577×479 | 1803×1497 | 流程图，5 个步骤标签 25-27 个汉字 |
| C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/selkie/spike/figure-html/out/sequence.png | 577×353 | 1803×1103 | 时序图，4 参与者 / 6 条消息 |
| C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/selkie/spike/figure-html/out/extreme.png | 577×136 | 1803×425 | 单节点 60 字长标签（60 字，2 行） |
| C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/selkie/spike/figure-html/out/flowchart-svg-legacy.png | 1480×360 | 1803×439 | **BEFORE**：同一 flowchart 走旧 `toSvg()` |
| C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/selkie/spike/figure-html/out/contact-sheet.png | — | 1290×1652 | 拼版对比（6 张新模板 + 1 张旧 SVG） |
| C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/selkie/spike/figure-html/out/crop-zh-300x200.png | — | 300×200 | 300ppi 图上 1:1 裁切（流程图第 1 个节点） |

旧图为什么必挂：`toSvg()` 的 `layout()` 把每个节点固定在 **240×70**、标签 16px 居中且不折行。
流程图标签 27 字 ≈ 432px 宽 → 左右各溢出 (432−240)/2 = **96px**，而节点间距只有 40px，
于是文字互相压住（见 `flowchart-svg-legacy.png`）。新模板里同一个标签在 356px 宽（内容自适应）
的节点里一行放得下；60 字极端样本在 577px 节点里折成 2 行，不截断、不溢出。

## 逐项自检（`spike/figure-html/out/results.json`）

浏览器实测（`getBoundingClientRect` + `scrollWidth/scrollHeight`，577px 布局，zoom 1）：

- **不溢出**：6 个样本的 `.box/.phead` 横向/纵向 `scrollWidth−clientWidth`、`scrollHeight−clientHeight` 全为 0；
- **不重叠**：节点、分层标签、连接件说明、消息标签两两求交，重叠面积 >2px² 的 0 对；
- **不被裁**：`.fig` 的 `scrollHeight` == 声明高度（420/420、297/297、435/435、479/479、353/353、136/136）；
- **尺寸**：每个 PNG 的 IHDR 宽都是 1803，高 = `round(布局盒高 × 3.124783)`，与请求逐像素一致；
- **中文清晰**：1803px 图上每张 2000-4000 个量化色（抗锯齿充分），`crop-zh-300x200.png` 是 1:1 裁切。
- **结构对得上**（DOM 计数）：arch-tb 4 band / 3 连接件 / 4 分组标签；arch-lr 4 分组 + 3 个横向连接件；
topology 4 band / 3 连接件；flowchart 5 band / 4 连接件 / 0 分组标签（按边分层）；sequence 4 条泳道 / 6 条消息。
- **箭头真的画出来了**（PNG 像素）：在相邻层之间的连接件中线取 ±4px 窗口，命中非白像素的行数
  为 arch-tb 90/119、84/112、83/112，topology 80/109 ×3，flowchart 77-78/106 ×4（gap 就是连接件高度）；
  分组标签色块中心取样也是非白（`chipSample=true`）。

## 确定性

- 同一 spec、同一进程连绘两次：6 个样本的 PNG **sha256 完全相同**；
- 换 Electron 进程整套重跑（两次）：sha256 逐个相同——两个不同进程出同一份字节
  （arch-tb `9148df0862e59068`、arch-lr `adc13d5a8826842c`、topology `a0235eaf88bf550f`、
  flowchart `a9110be69e022d92`、sequence `67451b3176cebed9`、extreme `ff6c79c33830e912`，各取前 16 位）；
- `spike/figure-html/run-probe.mjs`：每个样本连绘 5 次、3 轮（共 90 张）全部同 hash、像素差 0；
- HTML 里没有随机 id / `Date.now()` / 动画；行高是整数 px，所以估算高度与浏览器一致；
  渲染器自己等 `document.fonts.ready`，模板另外保留 `window.__figureReady` 供别的宿主复用。
- 诚实记录：最早一版验收脚本把测量窗口插在两次渲染之间，90 张里出现过 1 张 capture 差异
  （同尺寸、约 33% 像素差、无布局差）。把渲染阶段与测量阶段分开后无法复现（连续两次完整重跑 +
  90 张 probe 全同）。归因为共用离屏窗口的 capture 抖动（渲染器自身注释里也记了 offscreen
  导航/capture 的已知不稳定），不是模板里有时间/随机状态——因为同样的 HTML 串可以反复得到同一字节。

## 高度上限策略（>4000px）

`FIGURE_HTML_MAX_HEIGHT = 4000`。超过时按顺序尝试：TB 的层分 **2/3/4 栏**并排 → 仍超则切
**紧凑模式**（连接件 34→22px、节点内边距 8→6px、间距 10→8px）→ 仍超则夹在 4000。
夹住意味着内容会被裁，但这需要 ~60 层以上的图（A4 上已经一米多长），正常 spec 碰不到；
单测用 200 层流程图锁定了「不越过 4000」。

## 测试

- `apps/desktop/test/bid-writing-figure-html.test.ts`（新增，14 例）：4 类模板非空、布局盒宽 = 版心（`FIGURE_BODY_WIDTH_PX`）、
  长标签原样进 HTML、无固定节点宽/flex+max-width/overflow-wrap、单一调色板（blue/green/orange
  互斥）、group 归层、TB/LR、时序图 grid、确定性、高度上限、`htmlRenderTarget`、两处调用点与批量
  重渲确实走 `toHtml`、`renderDiagram` 的 `html` 分支（给了 html 不再套 shell，两个都不给报错）、
  `toSvg` 标注仅历史兼容。
- `test/bid-writing-figure.test.ts` + `test/bid-writing-figure-batch.test.ts`：24 例全绿
  （只改了「调用点传什么」的断言与批量重渲的 TARGET 来源）。
- `test/preload-api.test.ts` + 新测试：16 例全绿。
- `pnpm --dir apps/desktop typecheck` 绿；eslint 无告警。

## 改动清单

- `apps/desktop/agents/bid-writing/surface/figure-html.ts`（新，~720 行）：`toHtml()`（:689）、
  `htmlRenderTarget()`（:718）、`lineCount()`（:157）、`bandsOf()`（:215）、`planTb`（:368）、
  `planLr`（:437）、`planSequence`（:467）、统一样式 `htmlDocument()`（:555）。
- `figure-converter.ts:48` 加中性色 `EXPORT_PALETTE.neutral`（线/分隔线/泳道线，单一来源）；
  `toSvg()` 上方注明「仅历史兼容，勿用于新图」。
- `surface/index.tsx:2565,2571,2575,2585`（生成）与 `:2629,2630,2634,2640`（图源编辑重渲）：
  `toHtml()` + `html:` 字段 + `htmlRenderTarget()` + 回读 IHDR 自检。
- `surface/figure-batch.ts:273,274,279`：批量重渲改走 `toHtml()`；新增
  `readRenderedWidth()`（:170）供面板与批量共用。
- `electron/main/security/render-diagram-service.ts:22,99`：`RenderRequest.html` 可选，
  有 html 用整份文档，否则照旧 `shellDocument(svg)`。
- `electron/main/ipc.ts:994`、`electron/preload/api-types.ts:451`：透传可选 `html`，`svg` 变可选
  （老调用不受影响；全仓库只有标书面板与批量重渲调用 `renderDiagram`）。
- `spike/figure-html/`（新增）：`entry.ts` + `build.mjs`（esbuild 打产品模块）+ `specs.mjs`（6 个样本）+
  `render.mjs`（真机渲染/测量/拼版）+ `run.mjs`（起 Electron）+ `run-probe.mjs`（确定性探针）+ 本报告。

## 复现

```sh
node spike/figure-html/build.mjs
node spike/figure-html/run.mjs         # 验收：6 个样本 + BEFORE + 拼版图
PROBE_N=5 node spike/figure-html/run-probe.mjs   # 确定性探针（需用 electron 跑）
```

## 风险与未做

- 高度是**算**出来的（整数行高 + 与浏览器同口径的宽度分配），不是运行时测量；6 个样本实测
  完全一致，但如果将来改字号/行高/内边距，必须同步改 `Metrics`/`LINE`（单测锁了版心宽与 4 类模板，
  没锁具体像素高度）。
- 拉丁字宽是近似表（CJK 精确 1em）；靠 `naturalWidth` 的 +10px 余量与 `overflow-wrap:anywhere`
  兜底，不会溢出，但极端混排可能比预算多折一行（表现为节点内留白，不会裁字）。
- TB 为了压高度会分栏，跨栏的边画不成箭头，退回页脚「关系：A → B」串（正常 spec 不会触发）。
- 没有在真机 Sparkii 窗口里手动点一遍「生成图表」（需要真实工作区会话）；IPC 口径由单测 +
  同一渲染器的真机出图覆盖。

> 来源：`YueDJ/figure-html-templates` 分支的 `spike/figure-html/`（验收脚本与样本图未入库，样本可用该分支复现）。
