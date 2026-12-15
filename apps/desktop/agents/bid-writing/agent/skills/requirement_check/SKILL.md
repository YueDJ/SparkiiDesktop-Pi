---
name: requirement_check
description: 核对标书正文是否覆盖 input/requirements.json 里的每一条投标要求，把 status/evidence 写回该文件（不只在聊天里说结论）。用于提交前漏项自检。
---

对照 `input/requirements.json` 的每条要求，核对 `output/manuscript/*.md` 正文是否覆盖，
再把判定**写回同一个文件**。结论只留在聊天气泡里等于没做：工作台的「投标要求清单」
面板读的是文件，写回才会刷新，漏项才会被看见。

## 步骤
0. 先用 `ls` 查看实际文件，不猜固定文件名：确认 `input/requirements.json`、`input/manifest.md` 与相关资料是否真的存在。
1. 读 `input/requirements.json`：
   - 文件存在：继续逐条核对。
   - 文件不存在且有正式招标文件或可核对资料：先跑 `requirements_extract` 生成，没有清单可对，自检没有意义。
   - 文件不存在且处于无资料/无正式招标文件场景：不要硬生成假清单或编造条目；在回复中说明当前没有可核对的要求清单、待正式招标文件/资料补充后再提取，不把文件写成空壳假结构。
2. 读 `project.json` 的 `chapters`（id → 标题 / 文件），再逐章读实际存在的正文；不存在的章节文件跳过并说明。
3. 逐条判定，每条给出三样东西：
   - `status`：`covered`（正文确有响应且能指到位置）/ `partial`（提了但不完整、缺参数或资质证明）/
     `uncovered`（正文没写）；
   - `evidence`：**可核对**的证据 —— 章节 + 段落/小标题 + 原文片段（如
     `3.2 总体架构 第 2 段："平台采用双活部署…"`）。空证据不允许配 `covered`；
   - `chapterId`：该条命中的章节 id（原条目已有 `chapterId` 时不要覆盖成空）。
4. 用 write 工具把整份清单写回 `input/requirements.json`：**保留每条的 `id`、`kind`、`text`、
   `quote`、`points`、`mandatory`、`owner` 原值**，只改 `status` / `evidence` / `chapterId` /
   `note`，并更新顶层 `updatedAt`。不要新增、删除或重排条目，不要把文件写成别的结构。
   `source.file` 保留清单原值（指向实际存在的来源文件，如 `input/来源-招标雷达.md` 或解析后的 `input/招标文件.md`）。
5. 回聊天只放汇总：已覆盖 X 条 / 部分 Y 条 / 未覆盖 Z 条，并列出未覆盖与部分的条目编号 +
   一句话补写建议。工具返回 isError/拒绝/ENOENT/EISDIR 时不得声称已写回，先纠正重试，最终只报告真实结果。

## 写回格式（就是这个结构，原样保留清单骨架）
```json
{
  "version": 1,
  "source": { "file": "input/招标文件.md", "importedAt": 1796123456789 },
  "updatedAt": 1796123459999,
  "items": [
    {
      "id": "R-001",
      "kind": "qualification",
      "text": "投标人须具备建筑装修装饰工程专业承包二级及以上资质",
      "mandatory": true,
      "chapterId": "1",
      "owner": "",
      "status": "covered",
      "evidence": "1 投标函 第 3 段：\"我方持有建筑装修装饰工程专业承包二级资质（证书编号 …）\"",
      "note": ""
    }
  ]
}
```

## 规则（硬约束）
- **必须写文件**：不接受"只在聊天里给结论"；无资料场景按步骤 1 说明，不硬写假清单。
- **不许凭空判 covered**：给不出 `evidence` 就是 `uncovered` 或 `partial`。
- **不改正文**：只写清单；需要补写时说明改哪一章哪一段，由用户确认后再动正文。
- **不留假分**：`points` 缺失的条目保持缺失，不要因为正文提到就补一个分值。
- 判定依据只来自正文与项目资料；资料里没有的，宁可标 `uncovered`，不要假设"应该写了"。
