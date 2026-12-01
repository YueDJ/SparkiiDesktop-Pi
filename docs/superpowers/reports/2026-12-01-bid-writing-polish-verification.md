# 投标文件撰写智能体 — 体验完善核验与修复报告

**日期:** 2026-12-01
**基线:** `61761d4`（分支自 main 派生）
**对照计划:** `docs/superpowers/plans/2026-11-23-bid-writing-polish-plan.md`（v3.1）
**对照设计契约:** `DESIGN.md`
**本次提交:** `df3bd0e`、`550a5ae`、`6184079`

---

## 1. v3.1 计划 8 阶段落地状态

| 阶段 | 结论 | 证据 |
|---|---|---|
| 1 `listChatSessions` 补 `workspacePath` | **已做**（共享层早已落地） | `electron/main/ipc.ts:2333`（活跃会话 `rec?.workspacePath ?? s.cwd`）、`:2354`（空会话 `rec.workspacePath`）；`preload/api-types.ts:329/362` 有 `workspacePath?` |
| 2 标题修复 + 空会话重启兜底（N1/C1） | **已做，但缺计划指定的回归用例** | `ipc.ts:2371-2378`：`title` 缺失时用 fenced `workspaceFiles.execute('read',{sessionId,path:'project.json'})` 取 `name`，读不到静默走原逻辑；`src/App.tsx:421-436` 渲染层同源兜底（`workspaceName`）；surface 建项目即 `setChatTitle(id,name,'agent')`。**缺口**：`test/ipc.test.ts` 里没有「空会话 title 缺失 → project.json.name 兜底」用例（计划测试策略要求）。 |
| 3 侧栏派生分组（`projectScoped`） | **已做** | `packages/ui/src/patterns/Shell.tsx:169-195`（按 `workspacePath` 折叠为一行，组名 `workspaceName`，点击打开 `updatedAt` 最新一条）；`agent-catalog.ts:13/22/44`；`ipc.ts:3478`；`agents/bid-writing/manifest.yaml:8`；用例 `test/shell.test.tsx:87`、`test/app-general.test.tsx:83` |
| 4 对话组件物理隔离 + 两阶段标题 | **已做** | `agents/bid-writing/surface/standard-chat-bid.tsx`（fork 副本）、`title.ts`（fork，`placeholderOf` 改标书语义）、`bid-chat.tsx`（包装层 + `onSessionCreated` 读 `project.json.name`）；断言 `test/bid-writing-surface.test.tsx:767`（不得 import 平台 chat surface） |
| 5 编辑器去 tab + 对勾保存（单章模型） | **已做** | `surface/wysiwyg.tsx:170-200`（无 tab、整章源码、✓ 保存回调）；用例 `test/bid-writing-wysiwyg.test.tsx:47/59`、`bid-writing-surface.test.tsx:193` |
| 6 章节树 + 全文只读 + 复合锚点 | **已做** | `index.tsx:196-240`（点分编号树、展开/收起）、`fullChapters`（按章 fenced 读，不拼整本）、`data-anchor="<chapterId>::<blockId>"`（只进 DOM）、`editChapterFromBlock` 经 `chapters[].file` 反查；用例 `bid-writing-surface.test.tsx:207` |
| 7 测试更新与全量验证 | **部分达成** | 标书 8 个测试文件 77 用例全绿；`pnpm -r typecheck` 因**基线既有**的 `docx` 依赖缺失失败（见 §3）；全量 `vitest` 有 9 个与本智能体无关的既有失败 |
| 8 架构师复审 | **未做** | 需协调方调度（不在 worker 权限内） |

### 验收标准逐条

| 验收项 | 结论 | 证据 |
|---|---|---|
| 新建项目后侧栏与右栏显示项目名，未对话即重启仍在 | 代码已实现，**本机无法运行时验证** | `ipc.ts:2364-2378` + `App.tsx:421-436`；`test/ipc.test.ts` 在本环境无法 import（`docx` 未解析），因此该回归未被真实执行 |
| 侧栏组名固定为项目名；单条会话改名不影响组名 | 已做 | `Shell.tsx:179` `bucket.find((s) => s.workspaceName)?.workspaceName`；用例 `shell.test.tsx:87-105`（用户改名后仍显示「项目A」） |
| 删除最后一条会话 → 项目入口消失、磁盘文件保留（C4） | 已做 | `App.tsx:406` 起只由 `listChatSessions` 结果派生行；`ipc.ts:3328-3340` `deleteChatSession` 只删 Pi 会话记录/文件，不动工作区 |
| general / 知识问答 / 评审行为不变 | 已做 | `Shell.tsx:196+` 非 `projectScoped` 走原路径；用例 `shell.test.tsx:107`、`app-general.test.tsx` |
| 标书对话与 general 物理隔离 | 已做 | `bid-writing-surface.test.tsx:767` |
| 点击正文进入源码编辑，对勾保存后回渲染态 | 已做 | `bid-writing-wysiwyg.test.tsx:47/59`、`bid-writing-surface.test.tsx:193` |
| 章节树展开/收起、点二级标题滚动置顶、编辑回单章 | 已做 | `bid-writing-surface.test.tsx:207-245` |
| typecheck / lint / test 全绿 | **未达成（非本智能体原因）** | 见 §3 |
| 架构师复审通过 | 未做 | — |

---

## 2. 本次修了什么

用户视角的完整链路（新建项目 → 首次对话 → 大纲 → 编辑 → 对勾保存 → 章节树跳转 → 全文只读 → 导出 → 重启）走完后，修的是「表面通了、体验是坏的」那类问题。

### 2.1 P1 数据丢失（提交 `550a5ae`）

1. **切会话/切章/重挂载会静默丢正文**
   - 现象：编辑第 1 章输入「我改了很多字」→ 在左栏「对话记录」点另一条会话 → 正文回滚成磁盘旧文，**无任何提示**（probe 实测 `textarea.value` 回 `原始正文`）。
   - 现在：每次输入把草稿写 `localStorage`（`bw:draft:<projectId>:<chapterId>`，含 `baseText` 原文）；重新打开该章即恢复；`baseText !== 磁盘` （智能体或另一窗口改过文件）时以磁盘为准并丢弃过期草稿。保存成功清草稿。
   - 落点：`index.tsx:37-96`（草稿存储）、`:488` `markChapterDirty`、`:560-609` `editChapterFromBlock`（恢复/丢弃判定）、`:1160-1187` `saveChapter`
   - 用例：`bid-writing-polish.test.tsx` › *keeps unsaved edits when another conversation is opened…*、*restores the draft after switching chapters from the outline*、*does not resurrect a draft whose base text was rewritten by the agent*、*restores a parked draft after an app restart*
2. **导出会导出旧稿还报「已导出」**
   - 现在：存在未保存正文（当前章 dirty 或项目内有任何草稿）时拦截并给红色提示。
   - 落点：`index.tsx:1275-1278`；用例 *refuses to export while a chapter has unsaved edits*
3. **保存态不可见**
   - 现在：编辑态显示「未保存」chip、大纲对应章节行尾小圆点、保存失败/成功走 `bw-status-error` / `bw-status-ok` 语义色。
   - 落点：`wysiwyg.tsx:175-186`、`index.tsx:1712-1725`（`ChapterTree` `dirtyIds`）、`:1484`、`:1737-1758`；用例 *marks save failures with an error tone…*、*offers a single save affordance…*

### 2.2 P2 交互与信息（提交 `550a5ae`）

4. **只读态点正文空白区会跳去编辑第一章**（原 `chapters?.[0]`）→ 现在编辑「当前聚焦/当前章」（`wysiwyg.tsx:200`、`index.tsx:1749`）。用例 *blank-area clicks edit the focused chapter, not the first chapter*
5. **「对话记录」把内部 session UUID 当标题**（`会话 s-9f1c2d3e`）→ 现在显示会话标题、按标题搜索、无标题显示「未命名会话」、时间改相对时间（`index.tsx:93-110`、`:1702-1712`）。用例 *labels conversations by title and hides internal session ids*
6. **项目列表首帧误报空态** → 加载中显示「正在加载项目…」（`index.tsx:1479`）。用例 *shows a loading state instead of a premature empty state*
7. **只读态还挂着「保存 / 从对话生成图表」**（会把看不见的当前章写盘）→ 只在编辑态出现（`index.tsx:1737-1748`）。用例 *offers a single save affordance and hides chapter actions in the read-only view*
8. **向导第 1 步不校验项目名**，错误塞进列表底部状态栏 → 现在就地内联 `role="alert"` 错误、`Enter` 可进入下一步（`index.tsx:1051-1059`、`:1418-1426`）。用例 *requires a project name before the wizard leaves step 1*
9. **文案去工程口吻**：「资料线仍可用」「后端动态返回」「两条独立通道」「工作区边界或 IO 错误」「会话内文档工具」等改为用户语言，直引号统一「」（`index.tsx` 多处）。用例 *keeps UI copy free of engineer jargon and straight quotes*

### 2.3 DESIGN.md 一致性（提交 `df3bd0e`）

10. **颜色全部走设计令牌**：`.bw-root` 声明 `--bw-*` 令牌并取 `var(--color-*)`（兜底 = DESIGN 浅色值），因此壳层切暗色时本表面自动跟随。原先 60+ 处硬编码 hex 在暗色主题下是一整块亮白。
11. **字号收敛到刻度**：11.5/12/13/14/15/18/22（原 20px 标题、16px 顶栏、11px 徽标、10px 箭头出格）。
12. **语义色归位**：等待/准备中态用 `warn`（原自造 `#FEF3C7/#B45309`），风险态用 `risk`。
13. **大纲嵌套滚动 bug**：`.bw-outline ul { overflow:auto }` 会让每个子级 `ul` 各自成为滚动容器并剪裁子章节 → 改为只在 `.bw-outline > .bw-outline-tree` 滚动。
14. **窄屏 ≤1024**：新增媒体查询，三栏压成三行、抽屉整宽覆盖、顶栏可换行；原先 `240px 1fr 300px` + `padding-right: 440px` 会把正文列挤成零宽。
15. 顺带：`padding-right` 改为 `minmax(0,1fr)` 防内容溢出撑破网格、标题 `ellipsis` 防长项目名挤飞按钮。

用例文件：`apps/desktop/test/bid-writing-polish-styles.test.ts`（4 例）。

---

## 3. 校验结果（实际输出）

```
$ pnpm vitest run apps/desktop/test/bid-writing
 Test Files  8 passed (8)
      Tests  77 passed (77)
```

```
$ cd apps/desktop && npx tsc --noEmit -p tsconfig.json
(无输出)            → 渲染层（含 agents/bid-writing/**）类型干净

$ pnpm -r --if-present run typecheck
packages/ui typecheck: Done
apps/desktop typecheck: electron/main/security/docx-compile-service.ts(47,22): error TS2307: Cannot find module 'docx' …
apps/desktop typecheck: electron/main/security/docx-compile-service.ts(50,28): error TS2307: Cannot find module 'docx' …
apps/desktop typecheck: Failed
```

`git stash` 掉本次全部改动后重跑同一条命令，输出**完全一致**（同样两行 TS2307）→ **基线既有缺陷**：`docx` 只是 `packages/connectors` 的依赖，`apps/desktop/electron/.../docx-compile-service.ts` 直接 import 却没有在 `apps/desktop/package.json` 声明。

```
$ npx eslint apps/desktop/agents/bid-writing apps/desktop/test/bid-writing-polish*.test.ts*
(无输出)            → 无新增告警
```

全量 `vitest run apps/desktop/test`（作为参照）：

```
 Test Files  9 failed | 201 passed | 2 skipped (212)
      Tests  9 failed | 2436 passed | 7 skipped (2452)
```

9 个失败全部与本智能体无关且均属环境/原生依赖：`docx` 解析（`ipc` / `docx-compile-service` / `knowledge-settings` / `update-ipc` / `document-read`）、Windows 原生沙箱二进制（`windows-sandbox-spike` ×4）、伴生清单验签（`update/service`）、Node/pnpm 工具链发现（`host-shell-integration`）、symlink probe（`workspace-file-service.integration`）。标书相关文件 0 失败。

> 说明：`test/ipc.test.ts` 在**本机根本无法加载**（`Failed to resolve import "docx"`），所以计划里「阶段 1/2 的 IPC 级验收」这次没能真实执行，只能做代码级核对。这一点我不打折扣地记在缺口里。

---

## 4. 剩余清单（按优先级，需产品/协调方决策）

1. **P1 补 IPC 级回归用例**（`test/ipc.test.ts`，不在本 worker 边界内）：空会话 `title` 缺失 → `project.json.name` 兜底；读不到 → 保持原行为不报错。先修 `docx` 依赖，否则该文件跑不起来。**推荐：立刻补，这是 N1 的唯一真实回归网。**
2. **P2 全文只读没有「章首视觉分隔」**：多章拼接后（markdown 若不带 `# 标题`）读者分不清章节边界，大纲跳转看起来像没动。**推荐：渲染层加只读章首标示（不写入 markdown、不进导出），需产品确认形态。**
3. **P2 项目列表缺「删除项目 / 归档项目」**：C4 只说删最后一条会话项目行消失，用户无法在表面内主动删项目。**推荐：在卡片上加「…」菜单 → 归档（隐藏入口、保留磁盘），删除仍需审批。**
4. **P2 导出形态**：当前导出只用 `chapters[].title`，丢掉 `id` 层级编号（1 / 3.1），与大纲不一致。**推荐：导出标题用「编号 + 标题」，需产品确认封面/目录模板。**
5. **P3 大纲不显示章节状态**（todo/editing/done）：`Chapter.status` 字段存在但未渲染，经理看不到进度。**推荐：行尾灰点/绿点，与未保存标记区分。**
6. **P3 超长文档性能**：全文只读一次性渲染所有章节所有块（`ReactMarkdown` × N），50 章以上首屏可能卡。**推荐：按章虚拟化/懒渲染，先量测再决定。**
7. **P3 项目列表排序/搜索**：`projects` 按 `updatedAt` 排序但不可切换、无搜索框（会话列表有）。**推荐：沿用统一搜索交互。**
8. **P3 键盘**：编辑器无 `Esc` 退出、`Ctrl+S` 保存；`autoFocus` 已有。**推荐：补两个快捷键，与通用编辑器一致。**

---

## 5. 需要共享层配合（逐条给目标文件与最小改法）

1. **`apps/desktop/package.json`**：把 `docx`（`^9.7.1`）声明为 `apps/desktop` 的直接依赖（或把 `docx-compile-service.ts` 移到 `packages/connectors`）。否则 `pnpm -r typecheck` 与 `test/ipc.test.ts`（连带阶段 1/2 的全部 IPC 验收）永远无法通过/运行。
2. **`apps/desktop/test/ipc.test.ts`**：补「空会话 title 缺失 → `project.json.name` 兜底 / 读不到静默回退」两个用例（对应 `ipc.ts:2364-2378`）。
3. **`apps/desktop/src/App.tsx:421-436`**：`workspaceNames` 缓存目前一次刷新内有效；建议在 `workspace-relocated` 事件后清空该缓存（surface 已有同名监听），否则搬迁后侧栏组名可能短暂显示旧项目名。最小改法：搬迁事件回调里 `workspaceNames.clear()`（把 Map 提到 `refreshSessions` 外层）。
4. **`packages/ui/src/patterns/Shell.tsx:179`**：`projectName` 取 `bucket.find(s => s.workspaceName)`，若某条会话读 `project.json` 失败则该会话 `workspaceName` 为空——建议 `find` 换成「取最新一条**有名字**的」，并把「项目名缺失」显式降级为「未命名项目」而不是回落到 `latest.name`（否则用户单条改名会漏进组名，违反 C2 边缘情况）。
5. **共享 Composer / chat 副本同步**：`standard-chat-bid.tsx` 是 2026-11-23 的 fork。若平台最近改过 `src/surface/standard-chat.tsx`（例如队列/附件/思考级别），需按 fork 头注释里的约定人工同步一次——我这边没有改动它，也没有能力判断漂移范围。

---

## 6. 我不确定的地方

- **「未对话即重启仍显示项目名」我没能真机验证**：`ipc.test.ts` 不能加载，dev 端也未启动 Electron（本 worker 无 GUI 证据）。代码路径（fenced 读 `project.json.name`）我逐行读过且符合 C1，但「实测通过」这句话我不能说。
- **暗色主题**：我把颜色换成全局 `--color-*` 令牌，理论上壳层 `.dark` 切换即生效；但没有截图证据（jsdom 不渲染像素，本环境也没起 dev server）。如果壳层存在「表面容器重置了 CSS 变量」的情况，需要真机确认一次。
- **`bw-wysiwyg-hint` 文案**「点击正文进入源码编辑」我保留了原样：这是产品口吻选择（是否直接说「点击可编辑」更自然），我没擅自改。
- **引导队列/附件等右栏行为**属于 fork 副本，我只加了 `onSessionCreated` 的项目名读取，未逐条复核副本与平台版的功能等价性。
- 全量测试的 9 个失败我判断为环境问题（理由见 §3），但 `host-shell-integration` 与 `update/service` 具体是否与本机环境（Node/pnpm 路径、签名材料）相关，我没有逐项深挖——它们与标书表面无交集。
