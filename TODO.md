# TODO

## 数据存储位置（已确定）

- 默认数据目录：`%LOCALAPPDATA%\SparkiiDesktop\data`，由 `apps/desktop/electron/main/paths.ts`
  的 `defaultDataDir()` 解析（不再使用 `userData/data` 的 Roaming 路径）。
- 目录名采用 `SparkiiDesktop` 以避免与本地另一个名为 `Sparkii` 的应用数据目录冲突。
- `SPARKII_DATA_DIR` 仅作显式覆盖，用于开发 / CI / 便携 / 企业指定目录；
  持久化数据不得指向 `%TEMP%`。
- 不做 `%TEMP%\sparkii-dev-data` 迁移：开发环境与生产环境本就应隔离，各自独立。
- 数据暂按当前 Windows 用户平铺，`dataDirFor(userId)` 作为未来多用户隔离的预留接口。

## 已交付（2026-12-02）：招标雷达 / 标书写作对话区修复 + 一致性

### 1. 输入框聚焦后的蓝色线条 ✅

- 根因：`radar.css` 的遗留通用规则 `.tender-radar textarea:focus-visible { outline:2px … }`(0,2,1)
  压过了 `.ui-composer-input:focus { outline:none }`(0,2,0)；`.ui-composer-card{overflow:hidden}`
  把 2px 描边的左右与上边裁掉，只剩底部一条蓝线。
- 修法：
  - `radar.css` 的焦点规则只作用于雷达自己画的控件：`… :focus-visible:not([class*="ui-"])`，
    不再越界进共用组件；`radar.css` 里裸 `button/input/select/textarea` 的 `font:inherit` 保留（只影响继承）。
  - `packages/ui`：`.ui-composer-card:focus-within` 承担聚焦反馈（primary 边框 + 3px `controlFocusRing`），
    `.ui-composer-input:focus/:focus-visible` 保持无 outline。
- 证据：真实 Electron 应用里量到 `composerOutline: none`、`cardBorder: rgb(37,99,235)`、
  `cardShadow: rgba(37,99,235,.24) 0 0 0 3px`，全页无其他游离 outline。

### 2. 上下文占用改成圆环 ✅

- `packages/ui/src/patterns/ChatComposer.tsx` 的 `ContextUsageBar` 改成 18px SVG 圆环 + 百分比：
  阈值分级（<70 primary / <90 warn / ≥90 risk）、`isCompacting` 脉冲、空值为空环 + “—”。
  完整 `tokens / 窗口` 数字进 `title` 与 `.ui-visually-hidden`（读屏可读、窄列不溢出）。
- 位置从工具栏中部药丸移到右侧组（模型选择器前），420px 的雷达面板里不再抢宽度。
- `data-testid="context-bar"` 与 `ContextUsage` 契约不变（tender-radar / bid-writing / contract-review 共用）。

### 3. 两个智能体的对话区是同一份实现 ✅

- `standard-chat-bid.tsx` 与 `radar-chat-surface.tsx` 正文现在**逐字一致**，只允许四处不同：
  顶部 FORKED 说明、`src/` 相对深度、末尾导出别名、同目录 `tool-labels.ts`。
- 补齐到 bid 的能力：详略档 `ChatDetailLevelMenu` + minimal 档折叠工具调用的 `ToolCallSummary`、
  行内空态 `.chat-empty-inline`（与雷达同一套）、技能 chip 的 `skillNames`、`sanitizeOutgoing`。
- 工具名走 `.//tool-labels.js` 的 `toolLabel`（新增 `agents/bid-writing/surface/tool-labels.ts`：
  read/write/edit/delete/move/knowledge.search/report.export）；雷达那份从 `radarToolLabel` 改名。
- 差异改为显式 props：`permissionMode`（新建会话时随首个 prompt 传给内核）、
  `emptySessionView`（bid 用 `create-session` 引导屏，雷达默认 `composer`）。
  `PermissionModeSelect` 不再长在副本里，改由 bid 宿主放进 `toolbarExtra`。
- 防漂：`apps/desktop/test/chat-surface-parity.test.ts` 逐字比对两份正文（归一化深度与别名）。

### 4. 其他 UI 细节 ✅

- **标书大纲错位**：`.bw-outline li button`(0,1,2) 曾把 `.bw-outline-caret{padding:4px 0}`(0,1,0) 覆盖，
  拐点按钮拿到 10px 左右 padding，作为 16px flex item 的 `min-width:auto`（= min-content）撑到约 30px，
  于是“有子章节”的行整体右移。现收窄为 `.bw-outline-row > button:last-child`，拐点按钮
  `padding:0; min-width:0; align-self:stretch`（点击区靠行高，不占列宽）。实测同级标签左边缘
  caret 行与叶子行同为 941px，子级 955px（只缩 14px）。
- 章节标题改为 `span.bw-outline-label` + 省略号，未保存圆点 `flex:none` 不再被长标题挤掉。
- `.ui-recognition-quality-line` 补 `overflow:hidden; text-overflow:ellipsis`。
- `.chat-surface-head` 标题可收缩并省略号；`.chat-error` 补 `overflow-wrap:anywhere`；
  `.bw-topbar-meta` 补省略号。
- `.chat-empty-inline` / `.chat-suggestions` 的样式从 `radar.css` 上提到 `apps/desktop/src/styles.css`
  的 `.chat-*` 区（两个智能体共用，不再只有雷达长这样）。

## 仍待巡检（下一轮）

- 平台对话区 `apps/desktop/src/surface/standard-chat.tsx` 是第三份副本：它己有详略档与折叠摘要，
  但仍保留空会话时的 `chat-empty` + 「新建会话」引导屏（general / 法规问答的入口语义，暂时有意保留）。
  若要三处完全一致，需要把 `chat-empty-inline` / 工具名文案 / `permissionMode` 的形状反向同步到平台副本，
  并把 `test/chat-surface-parity.test.ts` 扩到三份（目前只锁两个智能体副本）。

- `packages/ui` 与三个 agent 私有的 `.btn/.badge/.tab` 与 `ui-*` 组件的圆角/字重/hover 仍有两套写法的位置，
  逐屏对比后统一到令牌。
- 长文本缺 `overflow-wrap` 的位置（工作区名、雷达采购人名称、审批 summary）继续核。
- `overflow:hidden` 容器承载可聚焦子元素时的 outline 裁剪：除 composer 外还没逐处排查。
- 已知与本轮无关的环境性测试失败：`packages/agent-host` 的 `pi-sdk-host-tools`（干净 HEAD 上同样失败）、
  以及 `windows-sandbox-spike` / `document-parse-layout` / `tender-radar-surface` 在并行满载时偶发超时
  （单独跑均通过）。
