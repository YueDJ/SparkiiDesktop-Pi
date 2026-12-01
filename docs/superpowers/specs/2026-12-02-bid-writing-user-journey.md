# 标书写作：现状能力与用户旅程差距

审计对象：`apps/desktop/agents/bid-writing/**`（含其调用的平台能力），`main` @ 76eabed。只读审计，未改代码。
证据格式为 `文件:行号`，行号对应该提交。

## 1. 现状一句话

现在能跑通的是：建项目 → 拖入资料 + 手写一段补充要求 → 智能体把章节大纲写进 `project.json.chapters` → 逐章生成 Markdown 正文 → 整章源码手改并保存快照 → 一键导出 DOCX。
停在：招标文件不会被解析成结构化要求，没有评分点/响应矩阵/漏项自检/章节状态/版本回看，导出件无目录与页码。

## 2. 能力清单表

| 能力 | 状态 | 证据 | 一句话说明 |
| --- | --- | --- | --- |
| 新建项目 + 固定工作区骨架 | 有 | `surface/index.tsx:1158`、`surface/project-store.ts:106` | 一次建好 `input/`、`output/manuscript|figures|versions|final` |
| 导入资料（文本立即建索引） | 有 | `surface/index.tsx:885`、`surface/project-index.ts:51` | 文本分块写 `input/.index/chunks.json`；PDF/Word/图片只落原字节 |
| 招标文件解析成结构化要求 | 无 | `surface/index.tsx:852`、`manifest.yaml:14` | 二进制在索引里只是一句占位；工具表没有 `document.read`（对比 `agents/contract-review/manifest.yaml:14` 有） |
| 「投标要求清单」 | 半个 | `surface/index.tsx:1742` | 只有一段手填自由文本，存成 `input/requirements.md`，无评分点/资格/目录字段 |
| 评分点 / 响应矩阵 | 无 | `surface/index.tsx:1744` | 全仓无评分点模型；"评分"唯一命中是输入框占位文案 |
| 章节大纲 | 半个 | `agent/skills/outline/SKILL.md:17`、`surface/index.tsx:1765` | 大纲由智能体写文件；界面树只读，无增删改名入口 |
| 漏项 / 覆盖自检 | 入口 | `agent/skills/requirement_check/SKILL.md:3`、`electron/main/agent-registry.ts:30` | 只是一段可被拾取的提示词，无按钮、无结果落盘 |
| 章节状态（未开始/草稿/待审/定稿） | 无 | `surface/project-store.ts:13` | 只有 todo/editing/done 三个字段，无任何写入方；`progress` 恒为 0/0（`project-store.ts:78`、`index.tsx:1579`） |
| 正文手改 + 保存 | 半个 | `surface/wysiwyg.tsx:277`、`surface/index.tsx:1260` | 点正文整章切 Markdown textarea；无富文本、无段落级编辑、无表格插入 |
| 块级补丁应用（AI 按段补） | 有（有前提） | `surface/index.tsx:1311`、`surface/block-merge.ts:71` | 三方合并 + 冲突双留；前提是正文带 `<!-- block: -->` 锚点，`addBlockAnchors`（`block-merge.ts:54`）从未被调用 |
| 引用来源与可追溯 | 半个 | `surface/context-lines.ts:19`、`surface/index.tsx:1357` | 资料进 prompt 有来源围栏；气泡上方只有"本轮引用 N"。无逐句出处字段；`knowledge.fetch_document` 有定义（`packages/connectors/src/knowledge/index.ts:84`）但不在工具表 |
| 图表生成 | 有 | `surface/index.tsx:1410`、`surface/index.tsx:1437`、`surface/figure-converter.ts:97` | 从上一轮对话抓图结构 JSON → SVG/draw.io/PNG → 图片引用追加到当前章 |
| 表格 | 无 | `electron/main/security/docx-compile-service.ts:87` | 只有图片/标题/列表/段落四种行；Markdown 表格行按普通段落输出 |
| 导出 Word | 半个 | `surface/index.tsx:1374`、`docx-compile-service.ts:99` | 单 section 平铺，无目录、页码、页眉页脚、封面套版；导出前要求无未保存草稿（`index.tsx:1377`） |
| 导出 PDF | 无 | `electron/main/security/docx-compile-service.ts:46` | 只有 `compileDocx` 一条导出路径 |
| 版本快照 / 回滚 | 半个 | `surface/version-store.ts:62`、`:101` | 按内容哈希差分存快照；`restoreFile` 只服务合并基线，界面无历史列表与回滚按钮，只显示"版本 vN"（`index.tsx:1599`） |
| 多人协作 / 指派 / 评论 | 无 | `docs/superpowers/specs/2026-11-17-bid-writing-agent-design.md:84` | 全仓无 assignee/comment；设计文档明确本期不做 |
| 段落回灌知识库 | 无 | — | 无写回知识库的代码路径 |
| 同项目多会话 | 有 | `surface/index.tsx:758` | 新对话绑同一工作区，是"同一人开多条线"，不是协作 |

## 3. 旅程对齐

**1. 立项**　现状：能建项目、拖入文件、手填一段补充需求、绑知识库（`index.tsx:977`/`1632`）。
目标：导入招标文件后自动得到投标要求清单。
缺口：PDF/DOCX 不进模型，评分点/资格条件/截止/目录要求没有数据结构，只有自由文本。

**2. 拆解**　现状：智能体按 skill 写 `chapters`，章节是标题+文件，没有评分点维度。
目标：每条评分点 → 章节 → 负责人，再出大纲。
缺口：无评分点模型、无负责人字段、界面不能改大纲，矩阵无处可落。

**3. 起草**　现状：按章生成 Markdown，整章源码手改，AI 补丁块级三方合并。
目标：段落级直接改 + 章节状态机（未开始/草稿/待审/定稿）。
缺口：无富文本/表格；状态字段空转；AI 补丁依赖锚点，而锚点没人生成。

**4. 审校**　现状：`requirement_check` 技能存在，靠用户在对话里点名，结果只在聊天气泡里。
目标：漏项、偏离、字数、格式、页码自检 + 一致性 + 每句可溯源。
缺口：无实现、无落盘、无 UI 入口；引用只有围栏标注，没有出处索引。

**5. 定稿导出**　现状：一键 DOCX，标题/段落/列表/图片。
目标：目录、页码、套版、版本冻结留痕。
缺口：编译器不支持目录/页码/表格；版本有快照但没有回看与恢复入口。

**6. 协作与沉淀**　现状：无。
目标：分工、评论、变更记录、优秀段落回灌。
缺口：整层缺失，且设计阶段已划为本期不做。

## 4. 差距清单（影响 × 成本排序）

先纠正三条假设，它们不是"要求没连上 UI"，而是底层不存在：

- "导入招标文件 → 得到投标要求清单"不成立：导入只落字节（`index.tsx:852`），智能体工具表无文档解析（`manifest.yaml:14`）。
- "响应矩阵：评分点 → 章节 → 负责人"不存在：没有评分点模型，也没有负责人字段。
- "章节状态：未开始/草稿/待审/定稿"不存在：`Chapter.status` 三值无人写入，界面也不显示。

| # | 差距 | 影响 | 成本 | 用户现在只能怎么做 |
| --- | --- | --- | --- | --- |
| 1 | 招标文件读不进来 | 极高 | 中 | 自己复制要点贴进输入框，或先开 Word 读 PDF |
| 2 | 无要求清单/评分点模型 | 极高 | 中 | 另开 Excel 手工对表 |
| 3 | 导出无目录/页码/套版 | 高 | 中高 | 导出后进 Word 排版，这一步注定要开 Word |
| 4 | 无审校与漏项检查 | 高 | 中 | 人工逐条对招标文件核 |
| 5 | 表格没有 | 高 | 中 | 导出后在 Word 里补表格 |
| 6 | 大纲不能改 | 高 | 低 | 让智能体重写整个 `project.json`，或忍着错结构 |
| 7 | 无章节状态与进度 | 高 | 低 | 用口头/微信对齐"谁写到哪" |
| 8 | 版本无回看/回滚 | 中 | 低 | 找不到旧稿就重写一遍 |
| 9 | 引用无出处 | 中 | 中 | 逐条人工核资质与案例 |
| 10 | 多人分工/评论 | 中 | 高 | 继续用 Word 批注 + 邮件合并 |

## 5. 下一轮建议

1. **让招标文件真正进模型**：给 bid-writing 开 `document.read`，导入时把解析文本落成 `input/*.md` 并进索引，界面不再只存占位。
   改：`agent/manifest.yaml:14`、`agent/tools.yaml`、`agent/capabilities.ts`、`surface/index.tsx` 的 `persistWorkspaceFiles`/`importWorkspaceFile`。
   做完用户不用再自己抄招标要求，也不用为了读 PDF 先开 Word。
2. **把"要求清单"变成文件**：新增 `input/requirements.json`（评分点/资格/截止/格式）与只读矩阵面板，每条挂章节 id 与负责人，`requirement_check` 结果落盘回这张表。
   改：`surface/project-store.ts`（类型）、`surface/index.tsx`（面板）、`agent/skills/requirement_check/SKILL.md`（输出格式）。
   做完用户不用另开 Excel 对表，也不用靠记忆确认"这条谁写"。
3. **导出补齐交付件形态**：`compileDocx` 增加标题收集生成目录、页脚页码、Markdown 表格；surface 增加版本列表与恢复。
   改：`electron/main/security/docx-compile-service.ts`、`surface/index.tsx`、`surface/version-store.ts`。
   做完用户导出后不必再开 Word 排版，旧稿可一键找回。

## 6. 不要做的（这轮不碰）

- 主题改版与三栏布局重排（`surface/styles.css`）。
- 多人协作/评论体系：缺账号、权限、冲突模型，一轮收不了。
- 进程池与运行时扩容、Pi 版本升级。
- 在平台核心里加标书业务分支（无 agentId 特判是硬约束）。
- 文生图、PPT 述标稿、外部系统写入（设计已明确不做）。
