# 投标要求清单变成文件 + 只读响应矩阵面板

base `main` @ `4f64f9a`（本工作区分支先 fast-forward 到该提交再动工）

## 1. 最终 schema：`input/requirements.json`（工作区根，与 project.json 同级）

```json
{"version":1,"source":{"file":"input/招标文件.md","importedAt":1796123456789},"updatedAt":1796123459999,
 "items":[
  {"id":"R-001","kind":"qualification","text":"投标人须具备建筑装修装饰工程专业承包二级及以上资质",
   "quote":"第二章 2.1","mandatory":true,"chapterId":"1","owner":"","status":"covered",
   "evidence":"1 投标函 第 3 段：我方持有建筑装修装饰工程专业承包二级资质","note":""},
  {"id":"R-002","kind":"scoring","text":"技术方案针对性：优 5-8 分、良 3-5 分","quote":"评分办法 技术部分 第 3 项",
   "points":8,"chapterId":"3.1","owner":"","status":"uncovered","evidence":"","note":""}]}
```

- `kind`: `scoring|qualification|format|deadline|other`（`other` 是兜底，模型给陌生类型也不丢条）；`quote` 是我新增的原文出处字段，供人工核对。
- `points` / `mandatory` **缺失即"未注明"**：字段不存在，不写 0、不写 `false`；`chapterId`/`owner` 恒为字符串（`""` = 未挂/未分派）。
- 读宽容：缺文件 → `missing`（空表不炸）；JSON 坏或 `items` 非数组 → `corrupt`（带 raw，只提示、绝不写回覆盖）；字段级脏值就地归一化（`"5分"`→5、`"已覆盖"`→`covered`、未知 kind→`other`、缺 id→序号兜底），认不出的字段收进 `extra` 保留。

## 2. 技能怎么产出它

- 新增 `agent/skills/requirements_extract/SKILL.md`：从 `input/` 原件或同名 `.md` 逐条拆（评分项/资格款/格式项/截止），硬约束写明"一条要求一条记录""不许编造分值，拿不准就省略 `points` 字段""未注明不许写成 0 分或非强制""已有文件先读、按 id 合并并保留 status/evidence"；**用 write 工具写文件**。
- 重写 `agent/skills/requirement_check/SKILL.md`：不再输出 `{"checks":[…]}` 聊天气泡格式，改成逐条判定后**整份写回** `input/requirements.json`（只改 `status`/`evidence`/`chapterId`/`note` + `updatedAt`），回聊天只放汇总。只回聊天不写文件 = 没做。
- `agent/prompts/system.md` 两处对齐：原则 2 点名该文件；写作约定新增"清单唯一真相源 + 面板只读它"。
- 代码侧同构：`surface/requirements-store.ts` 的 `parseRequirements / readRequirements / writeRequirements / applyCoverage`（先按 id、再按正文精确匹配；匹配不上的判定进 `unmatched`，绝不新建条目）。

## 3. 面板怎么摆

- 顶栏 `大纲` 右边新增 `要求清单` 开关（徽标 `2/3` = 未覆盖+部分/总数，状态存 `localStorage: bw:requirements`）；展开后是 `.bw-columns` 之上的横栏 —— 与左栏大纲、中栏正文同屏，不抢正文宽度。
- 每行：编号 / 摘要（悬停全文 + 证据小字）/ 类型 / 分值（缺→`未注明`）/ 强制性（缺→`未注明`）/ 命中章节（章节标题按钮，点一下走 surface 的 `focusChapter`，正文滚到该章章头）/ 状态徽标。未覆盖、部分行左侧 warn 竖边。
- 筛选：表头 `只看未覆盖`（未覆盖 + 部分 —— 部分覆盖也是漏项）。刷新：`reloadFromWorkspace` 的 1.5s 尾沿去抖 + 打开会话都会重读文件，另有 `重新读取` 按钮。
- 空态：无文件「还没生成要求清单，在对话里说“提取招标要求”试试。」；坏文件「无法解析（原因），原文件已保留…」；筛完为空「没有未覆盖的要求。」。
- 只读，无写入口；`owner` 只是字段（不做分派）；未动导出链路、`docx-compile-service.ts`、平台 `standard-chat.tsx`，无新依赖。

## 4. 测试证据

- 新增 `apps/desktop/test/bid-writing-requirements.test.tsx`（17 例）：合法 json → 逐条渲染 / 只看未覆盖筛选 / 章节跳转回调；缺文件与坏 json → 空态、不崩、断言未写盘且 store 原文未变；`applyCoverage` 写回后重读 status/evidence 正确、缺失 `points`/`mandatory` 仍缺失；`8 分`/`未注明`/`强制`/`非强制` 呈现且无 `0 分`；两条 SKILL.md 的 JSON 输出约定断言（防漂）。
- 回归：`bid-writing-surface` + `bid-writing-polish` 54 例绿；`bid-writing-profile` + `bid-writing-polish-styles` 5 例绿。`pnpm -r --if-present run typecheck` 全绿；eslint 只跑改动文件，0 error 0 warning。

## 5. 模型可能编造 / 漏条的地方

1. **分值**：区间分（5-8 分）模型倾向挑一个数，面板不做原文一致性校验，写错照显。
2. **漏条**：只靠技能里"回头对一遍目录"自纠，无机械校验；表格、附件、脚注里的要求（"正本 1 副本 4"）最容易被吞。
3. **`quote` 不实**：自由文本，能写出对不上的章节号，本轮没有回查原文。
4. **`covered` 偏宽**："提到了"常被判成"实质响应"，`partial` 被压成 `covered`；只有文字约束，无程序化证据核验。
5. **写回丢字段**：模型若自己重写整份 JSON 而非走 `applyCoverage`，可能丢 `quote`/`extra`，程序侧管不到。
6. **kind 误判**：`other` 能防丢条，但评分项被归成格式项会让"已知分值合计"少算。

## 6. commit

`d4bf4a4` — `feat(bid-writing): 投标要求清单落成 requirements.json + 只读响应矩阵面板`（本报告为紧随其后的 docs 提交）。
