# 章节状态机 + 可编辑大纲（标书写作）

base `main` @ `b0400ae`（本工作区分支先 fast-forward 到该提交再动工）。审计 §4 #6/#7 两条"高影响低成本"。

## 1. 状态值

`todo 未开始 → draft 草稿 → review 待审 → final 定稿`（`surface/chapter-status.ts` 的 `ChapterStatus`）。
- 四个值都是终态，**任意方向可回退**：下拉直接选，不做单向开关，也不记历史。
- 老数据：没有 `status` 字段 → `todo`（`normalizeChapterStatus`，读时归一，**不写盘、不迁移**）；早期三值 `todo/editing/done` → `todo/draft/final`。只有用户真的动了状态或大纲，写回时才落新值。
- `progress` 不再装饰：`chapterProgress()` 只数 `final`，`writeProject`（唯一写路径）顺手把 `project.json.progress` 对齐；界面自己的顶栏/项目卡也从 chapters 现算。

## 2. 四态由谁写

| 触发 | 位置 | 结果 |
| --- | --- | --- |
| ① 智能体写章节正文（write 工具，不经界面） | `index.tsx` `syncChapterStatusFromDisk`，挂在 1.5s 尾沿重读里 | 该章 → 草稿。同一文件正文变了就算；首轮"建大纲+写正文"同回合时，新出现的章节 id 只要有正文（不是 `# 标题` 占位）也算。待审/定稿被重写同样回退成草稿（正文改了，审定不再成立） |
| ② 人在大纲里改 | 行尾状态下拉 → `changeChapterStatus` | 直接落选定值 |
| ③ 人在正文编辑器里保存 | `saveChapter` | 该章 → 草稿（含定稿被改写后的回退） |

打开老项目只是建立基线：没变的内容不会被刷成草稿（有断言）。

## 3. 大纲编辑（只走 `writeProject`）

- 行尾操作（悬停/聚焦出现，键盘可达）：`＋子` `＋同级` `改名` `↑` `↓` `删除`；左栏标题行另有 `＋ 新增章节`。
- **重命名**：只改 `title`。`id` 与 `file` 一字不动（改路径会孤立正文、断掉 `requirements.json` 的 `chapterId` 绑定）。
- **新增**：id 取同级未占用的最小正序号（`2` / `3.2`），自带独立正文文件 `NN-标题.md`（沿用 `01-投标函.md`、`03-01-总体架构.md` 命名），先写 `# 标题` 占位再写 `project.json`；父级在前、子级紧随其后。
- **移动**：同级换位并连同子树整体移动，落盘顺序被规整成"父在子前、同级连续"。
- **删除**：确认条写明「删除 X 及其子章节？正文文件保留在 output/manuscript，不会被删除」+「有 N 条要求挂在这些章节上，删除后清单会显示「章节已删除」」。确认后**只删 `chapters` 条目（含子树），不删任何正文文件、不调删除 IPC**；正在编辑的章被删则落到剩余第一章。
- 要求清单：`chapterId` 仍指向不存在的章节时，面板显示 `章节已删除（3.1）`（不可点、不崩），而不是空按钮或异常。改 schema 之外的东西一概没碰。

## 4. 测试证据

- `apps/desktop/test/bid-writing-chapter-status.test.ts`（11 例，纯逻辑）：四态归一化（缺失/早期三值/大写/垃圾值）、四态互转与回退、`已定稿 1 / 5` 口径、id/文件名分配、新增同级与子级顺序、重命名 id/file 不变、移动连子树+边界返回原数组、删除只删条目、悬空要求计数。
- `apps/desktop/test/bid-writing-outline-status.test.tsx`（10 例，真 IPC 假实现，project.json 真读真写）：老数据按「未开始」且不写盘；四态逐态写盘 + `readProject` 重读一致 + 回退；顶栏 `已定稿 0 / 3 → 1 / 3 → 0 / 3`（不是 0/0、不是总数）；智能体首轮建大纲+写正文 → `[['1','draft'],['2','todo']]`；智能体重写正文 → 只该章落草稿、别的章节不动；改名后 id/file 不变；新增同级+子级顺序；上下移动顺序；删除确认文案 + 正文文件仍在 store + 清单显示「章节已删除」；取消删除不动盘。
- 回归（一次 ≤2 套件）：`bid-writing-requirements`（含改为 `章节已删除（9.9）` 的那条）+ `bid-writing-surface` 59 例、`bid-writing-polish` + `bid-writing-version-panel` 16 例、`app-bid-new-conversation` + `bid-writing-wysiwyg` 5 例、`bid-writing-polish-styles` + `bid-writing-send-feedback` 7 例、`bid-writing-chapter-status` + `bid-writing-p2` 26 例、`bid-writing-profile` 2 例，全绿。
- `pnpm -r --if-present run typecheck` 全绿；eslint 只跑改过的 7 个文件，0 问题。

## 5. 我认为还没做对的

1. **智能体绕过状态机**：状态靠"正文内容变了"反推，不是智能体显式上报。智能体若只改 `project.json`（比如自己写 `status: done`）或只改标点，界面侧无从校正；首轮若正文与占位 `# 标题` 一模一样（只有标题），仍显示未开始。
2. **无法区分"谁改的"**：另一窗口/另一人保存、版本回滚、AI 块级补丁都会触发"→ 草稿"，这在语义上算对，但会覆盖用户手工设的「待审」。
3. **删除不回写 `requirements.json`**：只让面板显示「章节已删除」，清账要人工或让智能体重跑 `requirement_check`（按边界不改那份 schema）。
4. **新增章节只有标题占位**：不自动进编辑态、不改 `blockId` 锚点，块级补丁对新增章节暂不生效。
5. **悬停才出的操作按钮**：触屏上没有悬停，只能靠聚焦/键盘；窄栏里六个小字按钮仍偏挤。删除确认是行内的，没有撤销。

## 6. commit

`50e6a11` — `feat(bid-writing): 章节状态机 + 可编辑大纲`（本报告为紧随其后的 docs 提交）。
