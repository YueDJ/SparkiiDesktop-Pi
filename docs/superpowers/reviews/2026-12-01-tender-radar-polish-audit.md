# 招标雷达（tender-radar）体验打磨：自查与修复记录

- 日期：2026-12-01
- 基线：`61761d4 feat(tender-radar): polish surface chat and attachment workflows`
- 分支：本工作区分支（未 push、未开 PR）
- 角色视角：企业投标专员（非技术），从列表走到跟进与评分解释
- 判据：`DESIGN.md`（token / 字号刻度 / 圆角 / 语义色 / 骨架）+ 其他智能体同类控件

## 0. 方法与证据

- 逐屏读代码 + 以真实使用者路径推演，逐条记录 `文件:行`、现行为、应为、严重度。
- 每条修复都先写失败用例（`pnpm vitest run apps/desktop/test/tender-radar`），再改实现。
- **没有截图**：本工作区只有 jsdom（无 Electron 壳、无 `window.sparkii`），组件渲染出来的
  结构与文案用测试钉死；纯视觉项（阴影/字重/动效）用「契约测试读 DESIGN.md + radar.css」钉死。
- 新增用例集中在 `apps/desktop/test/tender-radar-polish.test.tsx`（行为）与
  `apps/desktop/test/tender-radar-design-contract.test.ts`（样式契约）。

## 1. 自查发现（按屏）

| # | 屏 / 位置 | 现行为 | 应该的行为 | 严重度 | 处置 |
|---|---|---|---|---|---|
| 1 | 对话时间线 · `radar-chat-surface.tsx:796/806` | 工具卡标题直接打印内部标识 `radar.view.get`、`personal.notes.save`，投标专员看不懂智能体在做什么 | 中文动词（查看当前界面 / 保存我的补充） | **P1** | 已修 |
| 2 | 列表空态 · `radar-list.tsx:86` | 无任何数据时也说「暂无符合条件的商机」+「清除筛选」（首启、未配置服务时给出的动作是错的） | 区分「本范围还没有数据」与「筛选把它们挡住了」 | **P1** | 已修 |
| 3 | 列表 · 服务未配置/断网 | 配置错误横幅 + 错误空态同时出现，空态仍提示清除筛选 | 同 #2 | P1 | 已修（同 #2） |
| 4 | 附件 tab · `radar-detail.tsx` AttachmentRow | 点「预览/在本机打开/下载」后所有行一起变灰，无任何进度提示；团队附件要联网读字节，体感像按钮坏了 | 只标记正在读的那一行 + `aria-busy` | **P2** | 已修 |
| 5 | 共享成功提示 · `index.tsx` share() | `已共享给团队：demo-tender-002`，把内部 tenderId 给业务人员看 | 说清「去哪看」，不暴露 handle | **P2** | 已修 |
| 6 | 错误提示（列表/详情/通知） | 主进程把部分失败折成 `{"code":"CONNECTOR_DENIED","message":"unhandled"}`，界面原样打印 `unhandled` | 逐错误码给人话 + 下一步 | **P2** | 已修 |
| 7 | 样式一致性 · `radar.css` | 标题 24px/21px 不在刻度；按钮圆角 9px（DESIGN 10px）；同一类控件 8/9/10px 混用；页底 `#F4F6FA`（DESIGN `#F5F7FB`）、边框 `#E7EDF5`（`#EAF0F6`）；暗色边框 `#1E2A3E/#2A3A52`（`#1E293B/#28364A`）；`.badge` 21px 与 `.status-pill` 22px 同排错位 | 全部回到 DESIGN 语法 | **P2** | 已修 |
| 8 | 窄屏 chat 抽屉 · `index.tsx` chat-fab | ≤1439px 聊天面板是浮层，但没有 Esc 关闭、没有焦点返回，launcher 也没有 `aria-expanded` | 与其他抽屉同构 | **P2** | 已修 |
| 9 | 列表长标题 · `radar-list.tsx:18` | `.opportunity-title` 省略号截断且无 `title`，详情左侧「当前列表」同样；超长采购标题读不全 | hover 可读全文；详情标题换行不溢出 | **P2** | 已修 |
| 10 | 列表预算 · `radar-list.tsx:9` | `money(0)` → 「待确认」，把真实 0 预算报成缺失 | 只有非有限数才是待确认 | P3 | 已修 |
| 11 | 窄屏 · ≤1439px | `chat-fab` 浮在右下角，压住列表最后一行与「加载更多」 | 内容区留出底部空间 | P2 | 已修 |
| 12 | 状态筛选 · `radar-list.tsx:81` | 下拉把本地专属状态「已看 / 已忽略」和团队状态混在一起；在团队范围选它们必然空结果 | 选项按范围收窄 | P2 | 未修（产品决策） |
| 13 | 对话面板头 · `index.tsx:735` | 两个隐私开关只有图标 + `title`，业务人员不知道「我的商机 / 我的补充」是什么、开启意味着「允许进入模型」 | 需要有可见标签或说明入口 | P2 | 未修（产品决策） |
| 14 | 技能可见性 · `index.tsx:772` + `packages/ui/.../skill-slash.ts:7` | 三个 skill（compare_tenders / explain_score / followup_draft）只能靠手打 `/` 触发；而 `/explain_score` 的 chip 正则会截成「技能 · explain」，因为 `[a-z0-9-]` 不含下划线 | 建议 chip 可用、建议按钮与技能绑定 | P2 | 未修（共享层） |
| 15 | 详评反馈 · `radar-detail.tsx:186` | 「值得 / 不值得」点完只弹 toast，按钮仍可反复点，无已提交态（上一轮设计明确留作后续） | 提交后置为已反馈 | P3 | 未修 |
| 16 | 列表行 · `radar-list.tsx:18` | 表格行没有「当前打开」标记（返回列表后不知道刚才看的是哪条） | 行级 selected 状态 | P3 | 未修 |
| 17 | 列表加载 · `radar-list.tsx:86` | 只有 spinner，没有骨架；切换筛选时整块列表塌成 200px 空白 | 骨架行保持布局稳定 | P3 | 未修（无跨智能体先例，见 §5） |
| 18 | 详情动作顺序 · `radar-detail.tsx:142` | 团队商机的 primary（生成团队详评）夹在中间，认领在最左 | primary 位置统一（最左或最右） | P3 | 未修（产品决策） |
| 19 | 时间线 · `model.ts:52` | `daysLeft` 用 UTC 零点与本地 `Date.now()` 比，跨时区/深夜会出现差一天（上一轮已列为遗留） | 统一按本地日界 | P3 | 未修 |
| 20 | toast · `index.tsx:781` | 提示不自动消失、不响应 Esc，只能手动点 × | 4–5s 自动收起 | P3 | 未修 |
| 21 | 附件 · `radar-detail.tsx:39` | 团队附件 `parseStatus` 缺失时显示「待解析」，其实是未知 | 「解析状态未知」或省略 | P3 | 未修 |
| 22 | 附件 · 不支持的扩展名 | 预览/本机打开都不出现，只剩「下载」，没有一句解释 | 行内说明「该类型不支持预览」 | P3 | 未修 |
| 23 | 服务配置 · `apps/desktop/package.json` | 主进程 `electron/main/security/docx-compile-service.ts:47` 动态 `import('docx')`，但 `docx` 只是 `@sparkii/connectors` 的依赖，在本仓库（pnpm 隔离 node_modules）解析不到：`pnpm -r typecheck` 在基线就红，运行时也会缺模块 | 把 `docx` 声明进 `apps/desktop` 依赖 | **P1（工程阻塞）** | 未修（越界） |
| 24 | 主题单一来源 · `ui/theme/tokens.json` | 该文件仍是占位（`radius.md=6px`、`shadow.md=0 1px 2px rgba(0,0,0,.2)`），与 DESIGN/radar.css 完全不同源 | tokens 应是唯一来源 | P3 | 未修（共享层） |

## 2. 已修（分批）

1. `89f83b8 fix(tender-radar): show product labels for radar tool calls in chat`
   - `surface/components/tool-labels.ts`（新增）、`radar-chat-surface.tsx:796/806`
   - 用例：`radar chat tool labels › labels a radar tool call in product language…`、
     `…gives every declared radar tool a Chinese label`（读 `agent/tools.yaml` + `capabilities.ts` 做齐全性校验）、
     `…keeps unknown platform tools visible under their own name`
2. `b022811 fix(tender-radar): separate first-run, empty-scope and no-match list states`
   - `radar-list.tsx`、`radar.css`（`.empty-hint` / `.empty-actions`）
   - 用例：`radar list empty states › invites the first opportunity…`、
     `…tells the user their own opportunities live on this machine when 我的 is empty`、
     `…keeps the clear-filters action when rows exist but the filters exclude them`
3. `331263a fix(tender-radar): show which attachment is being read`
   - `radar-detail.tsx`（`fileBusyId` + `reading`）、`radar.css`
   - 用例：`radar attachment reading feedback › marks the row it is reading and disables the row actions while bytes arrive`
4. `5240af3 fix(tender-radar): stop leaking the tender id in the share confirmation`
   - `index.tsx` share()、`tender-radar-surface.test.tsx`
   - 用例：`shares manual business fields…`（改断言：toast 全文等于「已共享给团队，可在团队列表查看」）
5. `d806541 fix(tender-radar): keep internal error identifiers out of the UI`
   - `api-client.ts`（`describeError` + 逐码文案）、`index.tsx`（16 处用户可见文案改走 `describeError`）
   - 用例：`radar error copy › keeps a human sentence…`、`…never shows an internal error code or "unhandled"`、
     `…names the consequence for the codes the user can act on`
6. `87f5ad3 fix(tender-radar): let Escape close the slide-over chat panel`
   - `index.tsx`（Esc + 焦点返回 + `aria-expanded/aria-controls`）
   - 用例：`closes the slide-over chat panel with Escape and returns focus to the launcher`、
     `leaves Escape to an open dialog instead of collapsing the chat panel under it`
7. `82dd4ae fix(tender-radar): align tokens, type scale and radii with DESIGN.md`
   - `radar.css`（字号回刻度、`--r-card/--r-btn/--r-ctl/--r-overlay`、浅/暗 token、badge 高度、detail-facts 间距）
   - 用例：`tender radar follows the DESIGN.md contract` 6 条（读 DESIGN.md 解析刻度/圆角/token 再核对 CSS）
8. `c6b4d77 fix(tender-radar): readable long titles and honest zero budgets`
   - `radar-list.tsx`（`title` + `money`）、`radar-detail.tsx`（mini-list `title`）、`radar.css`（`overflow-wrap`）
   - 用例：`lets a truncated row title be read in full`、`list formatting edge cases › shows an explicitly zero budget…`
9. `8b3e59a fix(tender-radar): stop the floating chat launcher covering the list footer`
   - `radar.css`（≤1439px 内容区底部留白）
   - 用例：`keeps the last list row clear of the floating chat launcher`

## 3. 校验结果（实际输出）

```
$ pnpm vitest run apps/desktop/test/tender-radar
 Test Files  10 passed (10)
      Tests  194 passed (194)
```
（基线 173 条；新增 21 条）

```
$ npx tsc --noEmit -p apps/desktop/tsconfig.json
EXIT=0
```

```
$ npx eslint apps/desktop/agents/tender-radar apps/desktop/test/tender-radar-*.ts(x)
ESLINT_EXIT=0
```

```
$ pnpm -r --if-present run typecheck
packages/ui typecheck: Done
apps/desktop typecheck: electron/main/security/docx-compile-service.ts(47,22): error TS2307: Cannot find module 'docx' or its corresponding type declarations.
apps/desktop typecheck: electron/main/security/docx-compile-service.ts(50,28): error TS2307: Cannot find module 'docx' or its corresponding type declarations.
apps/desktop typecheck: Failed
```
→ **这一条在基线就红**：`apps/desktop/package.json` 未声明 `docx`（只有 `@sparkii/connectors` 有），
pnpm 隔离布局下渲染/主进程都解析不到。与本轮改动无关（我没有碰 `apps/desktop/electron/**`
与任何 `package.json`），但它是「验收缺一不可」里唯一没通过项，修法见 §4 第 1 条。

## 4. 需要共享层 / 工程配置配合（我没有改，越界）

1. **`apps/desktop/package.json`**：加 `"docx": "^9.7.1"`（与 connectors 同版本），否则
   `tsc -p tsconfig.electron.json` 永久红、打包后 `docx-compile-service` 运行时缺模块。**建议最优先做。**
2. **`packages/ui/src/patterns/skill-slash.ts:7`**：技能名正则 `^([a-z0-9]+(?:-[a-z0-9]+)*)` 不含 `_`，
   而招标雷达三个技能全是下划线命名（`explain_score`），用户打 `/explain_score …` 后
   `radar-chat-surface.tsx` 的 `UserSkillMessage` 会把 chip 截成「技能 · explain」。
   建议正则允许 `_`（或按 `agentSkills` 列表最长前缀匹配）。这条同时影响其他智能体。
3. **`packages/ui/src/patterns/ToolCard.tsx`**：目前标题只有 `toolName` 一个位置。雷达侧我已在
   fork 里传中文标签，但每个自定义智能体都会重复维护自己的标签表；建议上游支持
   `labels: Record<string,string>` 或让 agent manifest 声明 `displayName`，一次解决。
4. **`packages/ui/src/patterns/ChatComposer.tsx`**：雷达面板需要「当前隐私开关」的可见位置
   （见 §5 第 1 条）。如果最终决定在 composer 上做「本次对话可见范围」提示，需要这里加插槽。
5. **`apps/desktop/agents/tender-radar/ui/theme/tokens.json`**：仍是占位值（`radius.md:6px`、
   `shadow.md` 与 DESIGN 不一致）。真正的单一来源要么在 `packages/theme` 生成 `--r-*`，
   要么删除该文件避免误导；现在 radar.css 是事实来源，我加了契约测试防止它再漂。
6. **`apps/desktop/src/surface/standard-chat.tsx`**：`radar-chat-surface.tsx` 是它的物理 fork，
   本轮加的「工具卡中文标签」平台侧没有；同步时机由设计负责人定（fork 头部注释已写明规则）。

## 5. 剩余清单（按优先级，需产品/设计拍板）

1. **P2 隐私开关不可发现**：面板头两个图标开关只有 hover 提示。推荐：图标旁加 4 字可见标签
   「数据可见」，或在首次开启时用一次性内联说明「开启后模型可读到我的商机」。
2. **P2 技能感知**：建议把三个快捷建议与技能绑定（点击即 `/explain_score …`，时间线出现技能 chip），
   前提是 §4 第 2 条修好，否则 chip 会显示成半截名字。副产物：用户能看到「智能体正在用哪个技能」。
3. **P2 状态筛选混用范围**：推荐按 `filters.scope` 收窄下拉选项（团队范围不出现「已看/已忽略」）。
4. **P3 反馈已提交态**：推荐提交后按钮变「已反馈，感谢」并禁用；顺带避免重复计数。
5. **P3 列表行选中态**：推荐从详情返回列表时高亮刚看过的行（`aria-selected` + 浅底）。
6. **P3 加载骨架**：团队商机首屏 2–3 行骨架比 spinner 更稳；目前没有跨智能体先例，建议统一后再做。
7. **P3 服务端筛选/排序下推**：上一轮遗留，仍为「已加载窗口内筛选」。需要防抖 + 交互设计，不建议顺手改。
8. **P3 详情动作层级**：建议 primary（生成/共享）固定在最右或最左，认领与导出为次级。
9. **P3 `daysLeft` 时区**、toast 自动消失、附件不支持类型的行内说明：都是局部小修，可并入下一批。
10. **P4 截图/视觉回归**：本工作区跑不了 Electron，需要在有壳的环境补一轮真实截图（暗色、≤1024、长标题、空态各一张）。

## 6. 我不确定的地方

- **`/技能名` 是否真的触发运行时技能执行**：我只在 UI 层看到 `parseLeadingSkillSlash` 与 chip 渲染，
  没有在 Pi 运行时验证过「斜杠前缀会加载 SKILL.md」。所以我没有擅自把建议按钮改成斜杠发送（§5 第 2 条留作决策）。
- **`docs/tender-radar-uiux-draft.html`** 是早期原型稿，我没核它和当前实现的差异，也没有把它当判据。
- **窄屏 ≤1024 的实际挤压**：container query 断点（1439/1360/1180/900）与 jsdom 无关，我只能静态核对规则
  覆盖面，不能证明真实像素下不换行/不遮挡。§5 第 10 条需要真实截图。
- **团队的 `updateTenderStatus` 可选值**：详情页状态下拉给了「已暂停/已中标/未中标」，但接口签名收窄成
  `'new'`（`index.tsx` 里 `as 'new'` 强转）。我不确定服务端是否接受这些值，没动它（怀疑是既存类型谎报）。
