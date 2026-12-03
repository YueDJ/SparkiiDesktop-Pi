# 架构图重做 — 等宽分层带（调研 + 三版真图对比）

分支 `YueDJ/arch-redesign`（base `main`，定档前的设计批基于 `2bcce74`/`7f107c7`）。

> **owner 已定档**：A（等宽分层带）为 architecture 默认；topology 默认 B（有横切层时立柱，没有就退回 A）；
> C 不再做独立风格，改成 A 的 `groupCards` 装饰开关（默认关）。实现见 §10。只新增一个模板模块
`apps/desktop/agents/bid-writing/surface/figure-band-html.ts`，
`figure-html.ts` / `figure-frame.ts` / `figure-palette.ts` 一行未动（见 §6 闸门）。

spec：协和项目 8.3「总体技术架构」，从 `glad-clover-gzm/output/figures/fig-arch.json`
**复制**到 `spike/arch-redesign/spec/fig-arch.json`（sha256 `e524d60937215e8c…`，原目录只读不动）。

## 1. 问题（旧版为什么要改）

旧版 `toHtml()` 的 TB 布局里，节点宽度按内容权重分配（`nodeWeight` → `flex-grow`），
一层只有一个节点时卡片就按文字长短定宽。同一份 spec 实测（DOM 审计）：

| | 格子数 | 格子宽度（去重，px） | 格子高度（去重，px） |
|---|---|---|---|
| 旧版 | 7 | **89.5 / 109 / 206.5**（2.3 倍差） | 66 / 82 / 99 |

宽度跟着文字走，所以"接入层"那条带只有 89.5px 宽、右边一大片空白，而"两大体系"
占 206.5px——看上去是一排浮动的盒子，不是分层架构。

## 2. 调研：公认做得好的架构图怎么画（只写真正打开读过的页面）

| 来源 | 读到的事实 | 我们要抄的 |
|---|---|---|
| 国办《"互联网+政务服务"技术体系建设指南》（2017）[cac.gov.cn](https://www.cac.gov.cn/2017-01/13/c_1120300337_2.htm) | 「三、（三）平台技术架构」下设 **1.基础设施层 2.数据资源层 3.应用支撑层 4.业务应用层 5.用户及服务层**——五层，层名全是"能力层"名词 | 层数固定、层名短；层表达"提供什么能力"，不表达"哪个模块" |
| 《中医医院信息与数字化建设规范（2024版）》[gov.cn](https://www.gov.cn/zhengce/zhengceku/202412/content_6993540.htm) | 章序：基础设施 → 信息平台与业务应用 → **标准与测评** → **安全防护** → 数据管理与利用；第五十一条把安全拆成"安全物理环境/通信网络/区域边界/计算环境/安全管理中心" | 标准与安全是**贯穿**的体系，不占最上面一行——它们该是立柱（B 版据此） |
| Azure Architecture Center · N-tier [learn.microsoft.com](https://learn.microsoft.com/en-us/azure/architecture/guide/architecture-styles/n-tier) | "An N-tier architecture divides an application into logical layers and physical tiers"；上层可用下层、下层不许用上层；最佳实践 "Place each tier in its own subnet, and use subnets as a security boundary" | 一层一个职责、层带等宽等距；**层边界就是画箭头的地方**（跨层关系才画线） |
| AWS VPC 示例（私有子网 + NAT）[docs.aws.amazon.com](https://docs.aws.amazon.com/vpc/latest/userguide/vpc-example-private-subnets-nat.html) | "The VPC has public subnets and private subnets in two Availability Zones. Each public subnet contains a NAT gateway and a load balancer node…" | 同一套资源在两个 AZ / 公私子网里各画一份 → **同类组件对齐成规则的格子**，边界（VPC）画成外框 |
| C4 model · Notation [c4model.com](https://c4model.com/diagrams/notation) | "The type of every element should be explicitly specified"；"Every line should represent a unidirectional relationship. Every line should be labelled" | 盒子形状/尺寸只表示"是什么"，**不表示"多重要"**；箭头必须单向、必须带标签 |

**结论：抄这 5 条**

1. **层 = 满宽横带**，层名在左端（色块），层高只由本层文字量决定（不跟着别的层变）；
2. **层内 N 等分**（3 个三等分、5 个五等分），格子等宽等高，文字超长在格子里折行；
3. **"标规范/安全保障"这类不参与数据流的体系不占一行**，做贯穿主体两侧的立柱；
4. **箭头只画在相邻层之间**，一条边一根箭头 + 一个标签；隔层的边不硬画（纯 HTML 流布局
   没有端口坐标，画在中间某个边界上会让读者读错层）；
5. **图内不印标题、不印统计**：题注负责（与旧结构图同口径）。

## 3. 三版设计（同一份 spec、同一套共用框）

共同几何（三版都成立）：

- 布局盒宽 = 版心宽 `FIGURE_BODY_WIDTH_PX` = **577** 逻辑 px，格子用
  `repeat(N,minmax(0,1fr))` 均分 → 最后一格贴到右边界，**右侧不留空边**；
- 格子宽度只由**结构**（本层几格）决定，文字折行（`overflow-wrap:break-word`，
  不缩字号、不加省略号）；图内字号只有 12/13px（12px = **9pt**，梯底）；
- 层内等高：本层所有格子取同一高度，跨层不互相拉高（拉高一分,总高就顶到 375 上限）；
- 高度由模块**算**成整数 px 写进 `style`（行高 17/16px），不靠运行时测量回填；
- 两档间距：NORMAL（松）→ TIGHT（只压内边距/间距，字号不动），命中 375px 就用松档。

### A 版「等宽分层带」（`equal`）

```
[展示层][ 综合管理驾驶舱 | BIM三维孪生场景 | 大屏与移动端 ]
          ↕ 指标与场景输出
[应用层][ 能耗与环境管理 | 设备及管网全生命周期 | 大型设备运行监控 | 一站式工单 | 物业管理 ]
...
[接入层][ IoT接入网关 | 串口服务器采集 | IBMS只读对接 | API接口网关 ]
          ↕（虚线缝：这两层之间没有边）
[两大体系][ 标准规范体系 · 3 条 | 安全保障体系 · 3 条 ]
```

每层一条满宽横带 + 左端 76px 层名色块；层内 `N` 等分（3/5/3/3/4 格），层间固定通道画竖箭头，
标签在箭头右侧（不压线）。实测 6 层 20 格，松档（NORMAL），总高 **370px**。
"两大体系"这层有 2 个节点，格子变成 2 格（节点名 + 它的 3 条 items 折行）。

### B 版「根基式」（`foundation`）

```
[展示层]（满宽框，3 格）
        ↕
[应用层]（满宽框，5 格）
        ↕
[标准规范体系] │ [孪生基座层 3 格]  ↕  [数据层 3 格] │ [安全保障体系]
   （立柱）      └──────── 台身 ────────┘            （立柱）
        ↕ 统一采集（箭头只落在台身中列）
[接入层]（地基：满宽、2px 边框、底色更深，4 格）
```

规则（全部由 spec 结构推出来，不写死名字）：

1. 与任何边都不相连的层 → **每根立柱一个孤立节点**（本 spec 是标准规范/安全保障），
   节点名当框线图例，items 竖着堆；
2. 其余层按边的深度排：最深的在上（屋顶），最浅的在下（**地基**，满宽 + 加重的框）；
3. 台身只收窄"格数 ≤ 3"的层（`CORE_MAX_CELLS`）——4 格以上在立柱夹持下会窄到把字切碎
   （实测 5 格挤进 345px 内宽会把"设备及管网全生命周期"切成 4 行），宁可留在满宽区；
4. 立柱不够高时把差额补进台身层之间的通道（顺序不变、位置不变）。
5. 没有孤立层（例如拓扑图里每层都有边）时**自动退回 A**，不会出现无立柱的怪图。

实测总高 **365px**（紧档）。

### C 版「分组卡片 + 等宽层带」（`grouped`）

层带仍满宽、左端仍是色块，但层内先按**节点**分组：每个节点一张卡片（浅底 + 1px 边框 +
压线图例），卡片等分整条内容区，组内再等分 `items`。
本 spec 每层只有一个节点 → 卡片与层带重合，只有"两大体系"那层真的分成两张卡片
（标准规范体系 / 安全保障体系），所以 C 在这份 spec 上最接近 A；它的价值在
"一层多个节点、每节点几个子项"的 spec（那时 A 会把节点和子项混成一排）。实测总高 **372px**。

## 4. 数字（`spike/arch-redesign/out/results.json`、`pixels.json`）

| 版本 | 布局盒 | PNG | 格子 | 格子宽（去重） | 格子高（去重） | 渲染 | 溢出 | 重叠 | 裁切 | 图内字号 |
|---|---|---|---|---|---|---|---|---|---|---|
| 旧版（对照） | 577×348 | 1803×1087 | 7 | 89.5 / 109 / 206.5 | 66 / 82 / 99 | 257ms | 0 | 0 | 否 | 12/13 |
| A 等宽分层带 | 577×**370** | 1803×1156 | 20 | 92.2 / 117.3 / 159 / 242.5 | 40 / 49 / 51 | 237ms | 0 | 0 | 否 | 12/13 |
| B 根基式 | 577×**365** | 1803×1141 | 24 | 100 / 107.7 / 108.6 / 136.8 / 185 | 34 / 36 / 45 | 244ms | 0 | 0 | 否 | 12/13 |
| C 分组卡片 | 577×**372** | 1803×1162 | 24 | 75.2 / 92.6 / 117.3 / 158.3 | 34 / 45 | 225ms | 0 | 0 | 否 | 12/13 |

- **溢出 0**：`.cell/.chip/.cap/.gl/.ct/.cs` 的 `scrollWidth−clientWidth`、
  `scrollHeight−clientHeight` 全 ≤ 1px（文字没有被格子挤出去）；
- **重叠 0**：格子两两、以及通道标签/图例与格子求交，面积 > 2px² 的 0 对；
- **裁切 0**：`.fig` 的 `scrollHeight` == 声明高度（370/365/372）；
- **等宽等高**：同一 `.grid` 内格子宽度、高度差 ≤ 0.5px（跨层不等高是设计：
  层高由本层文字量决定，统一取 51px 会让 A 超到 416px）；
- **贴边**：A 的格子右边正好 577（贴版心）；B/C 的**框**到 577，格子比版心少 5/3px
  （框的内边距 + 边框）——像素体检里"最右列有墨"三版都为真；
- **图内不印标题/统计**：生成的 HTML 里 `class="hd"`、`class="ftr"` 各 0 处；
- **像素体检**：三版墨覆盖 65.6–69.8%、量化色 885–965（中文抗锯齿充分）、层名色块是
  实心蓝 770/775 行（B 没有左端色块，层名是框上的图例，所以是 38 行）、
  层间通道内非白像素 113–229 行（箭头真的画出来了）。

## 5. 确定性

- 同一 spec、同一进程两次生成：6 个样本的 HTML sha256 全同（`gen.mjs` 跑两遍比对）；
- 两个独立浏览器进程各出一遍：6 张 PNG 的 sha256 **逐个相同**，
  且每张在同一进程里重新加载再出一遍也相同（`可复现=true`）：
  - old `b4debd04212f4432`、A `6d7ec1397c769805`、B `ccb09cdc73017c04`、
    C `8d1c353169439363`（各取前 16 位）；
- 模板里没有随机 id / 时间戳 / 动画，高度是算出来的，`figureShell` 自己等
  `document.fonts.ready`。

## 6. 闸门：`flowchart` / `sequence` 逐字节不变

- `git diff main -- apps/desktop/agents/bid-writing/surface/figure-html.ts
  apps/desktop/shared/figures/figure-frame.ts apps/desktop/shared/figures/figure-palette.ts`
  **为空**；`git status --porcelain` 里本分支只有新增模块一个条目。也就是说渲染链路上
  没有任何一个字节被改过，同一输入必然同一输出。
- 顺手留了两张回归闸门图（同 `test/bid-writing-figure-html.test.ts` 的 spec：
  流程图 25–30 字长标签、4 参与者 6 消息时序图），作为**本分支的基线哈希**，将来接产品
  时对照：`guard-flowchart 1803×994 946b4314fa557de8`、`guard-sequence 1803×869
  f6dd0128caed512c`（PNG sha256 前 16 位，渲染器参数同上）。
- 文件本身：`figure-html.ts` `64f4d09ee4bf1778…`、`figure-frame.ts` `6c82857970b3e0cf…`。

## 7. 选型建议

**`architecture` 默认 A（等宽分层带）。** A 的几何只依赖"每层几格"，与文字长短无关，
对任何 spec 都稳定；372/370/365 三版都在 375px 内，但 A 用的是**松档**（格子 40–51px、
通道 24px），B/C 已经压到紧档——同样内容 A 的余量最大。
**`topology` 也用 A**；只有 spec 里真的存在"与数据流无关的安全域/体系层"时才用 B
（B 会自己检测：没有孤立层就退回 A，所以把它设成拓扑的默认也不会画出怪图）。
C 留给"一层多个节点、每节点多个子项"的 spec，本 spec 上它退化到几乎等于 A。

## 8. 复现

```sh
node spike/arch-redesign/gen.mjs     # 4 张设计稿 + 2 张闸门 → out/*.html + index.json
node spike/arch-redesign/render.mjs  # 300 ppi 出图 + DOM 审计 → out/*.png + results.json
node spike/arch-redesign/audit.mjs   # 像素体检 + 拼版 → out/pixels.json + contact-sheet.png
```

（不装依赖：TypeScript 源码用 Node 22 的 type stripping 直接跑，`tsloader.mjs` 只做
`./x.js → ./x.ts` 的解析；出图用本机 Chrome/Edge 的 CDP，倍数语义与产品的离屏
Electron 渲染器一致：1803/577。）

## 9. 没做的 / 留下的坑

- **没接产品默认**：本批之前 `toHtml()` 仍走旧的 TB/LR（**§10 已接**）；
- **没跑 typecheck、也没加 vitest 用例**：这个 worktree 没装 `node_modules`（没有 `tsc`/vitest），
  两样都验证不了，所以不交未经检验的断言；实现批次请先跑 `pnpm typecheck` 与新增用例
  （建议锁：层内格子等宽、总高 ≤ 375、HTML 两次生成同哈希、图内无 `.hd/.ftr`）；
- **隔层的边不画**：本 spec 没有这种边，旧模板也是这个取舍（HTML 流布局没有端口坐标）；
- **C 在这份 spec 上与 A 差别小**（每层只有一个节点，见 §3）；
- **B 的格子比版心少 5px**：那是框的内边距 + 边框，框本身铺到 577。

## 10. 实现批（owner 定档 A 之后）

### 10.1 定档与接产品

| 项 | 改法 | 文件 |
|---|---|---|
| architecture 默认 | `toBandHtml()` 的 `equal`（满宽层带 + 左端色块 + 层内 N 等分） | `surface/figure-band-html.ts` |
| topology 默认 | `bandStyleOf()` → `foundation`；**没有与边无关的层就内部退回 `equal`**（类名跟着几何走，`banded equal`） | 同上 |
| C 收成装饰 | 不再是 `BandStyle`，改成 `toBandHtml(spec, { groupCards: true })`：同节点的相邻格子加浅底卡片 + 组名，默认关 | 同上 |
| 分派 | `toHtml()` 顶部：`architecture`/`topology` → `toBandHtml()`；`flowchart`/`sequence` 走原路径 | `surface/figure-html.ts` |
| 分层口径 | `bandsOf()`/`flowBands()`/`KIND` 拆到新文件，两个模板共用（顺带解开 `figure-html ↔ figure-band-html` 的循环） | `surface/figure-bands.ts`（新） |
| 9pt 红线 | `bandFitWarning()` + `figureWarnings()`：天然高超过 `375/0.75 = 500px` 时点名"缩放后图内最小字会小于 9pt" | 同上 / `figure-html.ts` |
| 老 TB/LR | `planTb/planLr` 保留，但**只服务 `flowchart`/`sequence`**；删掉会改到共用 CSS 的字节（= 破坏 flowchart 逐字节不变），所以留着并注明 | `figure-html.ts` |

边的三条规则（不丢信息，与旧 TB 同口径）：相邻层 → 层间竖箭头；**隔层** → 落在靠下那个边界上、标签补目标层名；**同层** → 层内对等链路条（两端写名字）。

### 10.2 测试（`test/bid-writing-figure-html.test.ts`，新增 7 条）

同层格子宽高差（每层只有一种高度，整数 px）、层带宽度 = 577（`bandCellWidth` 的 N 等分算术 + `repeat(N,minmax(0,1fr))`）、
图内每个 `font-size` ≥ 12px（9pt）、层数为 1 不退化、`groupCards` 开关（关 = 无 `.grp/.gl`，开 = 5 张卡 + 4 条组名）、
拓扑横切层 → 立柱（`frame pillar` ×2）、`flowchart`/`sequence` **逐字节哈希闸门**。

- `pnpm --dir apps/desktop run typecheck`：`tsconfig.json` + `tsconfig.electron.json` 双工程通过。
- 套件：figure-html 35、figure-charts + figure 47、figure-batch 45、visual-batch3 + placeholder 19、docx-figure-fit + category-labels 22 —— 全绿。
- **两处本来就在 main 上红**（与本批无关，已用 `git stash` 在未改动的 main 上复现）：
  `bid-writing-polish-styles` 的"不得出现原始色值"（`styles.css` 里 `var(--bw-risk, #b42318)` 的兜底色），
  `figure-inner-title` 的"数据图图头差 37px"（图表主体把图头高度吸收了）。都没动。

### 10.3 真机复验（`spike/arch-redesign/e2e/20261203-1809/`）

路径：复制协和项目 → 重渲 5 张图 → 导 docx → **WPS 12** 导 PDF → pdfjs 逐页出图。

| 步骤 | 结果 |
|---|---|
| 复制 | `project/`（原目录只读未动） |
| 重渲 | `fig-arch 577×370 → 1803×1156`；fig-devices/energy-devices 750、fig-energy-flow 1122、fig-gantt 1153（与上一批同尺寸，说明另外三类没被波及） |
| 导出 | `after.docx` 1,117,400 字节，3 章 / 7951 字 / 7 张图，254ms |
| PDF | `after.pdf` 1,461,524 字节；**页数 14**（与上一批一致） |
| 图 8-1 | 正文页 **p03**（p02 是图目录里的条目）；题注抽出来的原文是 `图8-1总体技术架构` |
| 图区 | p03 上按品牌蓝找到图区包围盒 `885×563 @ (170,685)`（144dpi）≈ 版心 577 逻辑 px，未越页 |
| 逐字节 | docx 的 `word/media` 里那张图 sha256 = **6d7ec1397c769805**，与 §4 审计过的 A 版 PNG **完全相同** —— 页面上放的就是本次重渲的图，不是旧位图 |

截图（绝对路径）：

- `C:\Users\YDJ\orca\workspaces\SparkiiDesktop-Pi\anthias\spike\arch-redesign\e2e\20261203-1809\pages\page-03.png`（整页）
- `C:\Users\YDJ\orca\workspaces\SparkiiDesktop-Pi\anthias\spike\arch-redesign\e2e\20261203-1809\page-03-figure.png`（只裁图区）

踩到的一个坑（记下来省下一次）：WPS COM 第一次在**深路径**下报"文档打开失败"（三次重试都失败），
把同一份 docx 复制到 `%TEMP%\wpsprobe\` 再导就成功——不是 docx 的问题，是 WPS 那次的开档抖动。

### 10.4 这一版已知的边界

- **层数很多时不再分栏**：A 每层约 55–70px，10 层以上天然高就超过 500px，缩放后图内最小字会掉到 9pt 以下；
  现在不夹平、也不偷偷分栏，由 `bandFitWarning()` 在导出体检里点名（30 层链路的用例锁了这条行为）。
  真要撑 10+ 层，需要另开一版"分栏/折叠"设计，不在本批。
- `topology` 的立柱只在"有 1–2 个与边无关的层"时成立（超过两根退回 A）；
- 隔层的边只画在靠下的边界上（标签带目标层名），不画贯穿箭头——HTML 流布局没有端口坐标。

> 来源：`YueDJ/arch-redesign` 分支的 `spike/arch-redesign/`（验收脚本与样本未入库，可用该分支复现）。
