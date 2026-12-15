---
name: requirements_extract
description: 从招标文件逐条提取投标要求（评分点/资格条件/格式要求/截止时间），写成工作区的 input/requirements.json，供工作台「投标要求清单」只读矩阵显示。
---

把招标文件拆成**逐条、可核对**的投标要求，写成文件。这是「漏项」能被看见的前提：
不落盘的清单等于没有清单。

## 步骤 0：先看实际资料，不猜文件名
1. 先用 `ls` 列出工作区 `input/`（不要直接 `read` 目录），并读取 `input/manifest.md` 或实际清单，确认究竟有哪些文件。
2. 只读取实际存在的文件：招标文件原件（PDF/Word/Excel）优先读同目录同名 `.md`（平台已解析正文）；补充需求 `input/requirements.md` **仅在清单中存在时**读取；已存在 `input/requirements.json` 时**先读再改**，保留已有条目的 `status` / `evidence` / `chapterId`。
3. 文件不存在就跳过并在回复中说明，严禁猜固定文件名去读取不存在的文件。
4. 无正式招标文件（`input/` 只有 `manifest.md`、`来源-招标雷达.md` 等）时：不得引用不存在的 `input/招标文件.md`、`input/requirements.md`、`input/补充需求.md`；可创建 `input/requirements.json`，但 `items` 只能来自实际存在的 `input/来源-招标雷达.md` 中可核对的真实信息（`quote` / `source.file` 指向实际文件），缺失内容在 `note` 写明「待正式招标文件确认」；不得编造评分/资格/废标/格式条款。若没有任何可核对条目，不要写假清单，在回复里说明待正式招标文件补充即可。

## 输出（必须写文件）
用 write 工具把清单写入工作区 `input/requirements.json`，不要只在聊天里贴 JSON。有正式招标文件时 `source.file` 填实际来源文件（如 `input/招标文件.md`）；无正式招标文件时指向实际存在的来源文件（如 `input/来源-招标雷达.md`）：

```json
{
  "version": 1,
  "source": { "file": "input/招标文件.md", "importedAt": 1796123456789 },
  "updatedAt": 1796123456789,
  "items": [
    {
      "id": "R-001",
      "kind": "qualification",
      "text": "投标人须具备建筑装修装饰工程专业承包二级及以上资质",
      "quote": "第二章 投标人资格要求 2.1（原文摘录）",
      "mandatory": true,
      "chapterId": "1",
      "owner": "",
      "status": "uncovered",
      "evidence": "",
      "note": ""
    },
    {
      "id": "R-007",
      "kind": "scoring",
      "text": "技术方案针对性，优 5-8 分、良 3-5 分、一般 1-3 分",
      "quote": "评分办法 技术部分 第 3 项",
      "points": 8,
      "chapterId": "3",
      "owner": "",
      "status": "uncovered",
      "evidence": "",
      "note": ""
    },
    {
      "id": "R-012",
      "kind": "deadline",
      "text": "投标文件递交截止时间 2026-12-31 09:30",
      "mandatory": true,
      "chapterId": "",
      "owner": "",
      "status": "uncovered",
      "evidence": "",
      "note": ""
    }
  ]
}
```

字段约定：
- `id`：`R-001` 形式，稳定且不重排（后续 `requirement_check` 靠它写回状态）；
- `kind`：`scoring` | `qualification` | `format` | `deadline`（其它一律不要新建，选最接近的一类）；
- `text`：一句话说清「甲方要什么」，尽量保留招标文件措辞，不加工、不合并多条；
- `quote`：原文出处（章节号 / 页码 / 摘录片段），**可核对**靠它；读不到原文就别编，留空；
- `points`：**只有招标文件明确写了分值才填**。区间分（如 5-8 分）填上限并在 `note` 写清区间；
  拿不准的**整条省略 `points` 字段**（不是填 0、不是估一个"大概 5 分"）；
- `mandatory`：废标条款 / 资格性强制项填 `true`；招标文件没写就省略该字段（不要默认 `false`）；
- `chapterId`：对应 `project.json.chapters[].id`；大纲还没生成就留空 `""`，不要臆造编号；
- `owner`：本轮不做分派，一律 `""`；
- `status`：新提取的条目一律 `uncovered`；`evidence` / `note` 新提取时留空（待确认的缺失项写「待正式招标文件确认」）。

## 规则（硬约束）
- **逐条**：一条要求一条记录。评分办法按"评分项"拆，资格条件按"款"拆，格式要求按"项"拆。
  一条记录里塞两件事，就会漏掉其中一件。
- **不许编造**：分值、强制性、截止时间只写招标文件里真有的。没写就省略字段，
  绝不用训练常识补齐，也绝不把"未注明"写成 0 分或"非强制"；没有任何原文依据的评分/资格/废标/格式条款不得新建，缺失项只能写 note「待正式招标文件确认」。
- **不许漏条（有正式招标文件时）**：评分办法的每一评分项、资格条件的每一款、废标条款、格式与目录要求、
  递交时间与份数要求都要有对应条目。提取完回头对一遍来源目录，确认节数对得上。
- **只写清单，不改正文**：不修改 `project.json.chapters`、不改 `output/manuscript/*`。
- **不覆盖已有判定**：文件已存在时，按 `id`（或正文完全相同）合并，保留原有 `status`/`evidence`；
  新增条目追加在末尾并延续编号。
- **工具失败不得声称完成**：write 失败（isError/拒绝/ENOENT/EISDIR）时先读错误并用正确路径重试；最终只报告真实写入结果。
- 写完回一句话汇报：共 N 条（评分 a / 资格 b / 格式 c / 截止 d），其中 M 条未标注分值。
