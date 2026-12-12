# 交付报告 · item 193（商机详情 = 决策页）

## 1. 设计稿路径与主要文件

| 文件 | 内容 |
|---|---|
| `docs/design/radar-detail-decision/index.html` | 设计说明 + **10 张** 1440×900 画面。两列排布，点任意画面 1:1 放大（Esc 关闭）；`?theme=dark` 深色、`?shot=<screen>` 单屏截图（`detail-full / detail-thin / team-review / timeline-open / original-doc / material-missing / peers-cases / peers-empty / detail-excluded / attachments`） |
| `docs/design/radar-detail-decision/NOTES.md` | owner 已拍板的 10 条（§0 决策表）、每个区块的数据来源字段、缺失与三/四态绘制规则、与现有组件的复用落点、数据侧缺口 9 条 |
| `docs/design/radar-detail-decision/REPORT.md` | 本文件 |

只新增这三个文档，未改 `apps/`、未加页面、未动导航与设置。分支 `YueDJ/design-opportunity-decision-page`，PR 复用 **#97**（没有另开）。

### 这一轮改了什么（首版 8 屏 → 10 屏）

| 屏 | 改动 |
|---|---|
| 01 `detail-full` | mini-list 明确保留；7 维格只留 label + 分数/max；中标同行我方行改成极轻「我方」标记，脚注去掉团队汇总 |
| 02 `detail-thin` | 补齐「未评分/评分失败不给 0」的空白 track；下一步文案改为「前几段」而不是「第 1 页」 |
| 03 `team-review` | 时间线折叠行标「已读」（默认折叠态） |
| 04 `timeline-open` | 改为**有未读公告更正 → 自动展开一次**：橙色折叠行 + `未读 1 · 已自动展开` + 条目 `未读` pill，看过即标已读 |
| 05 `original-doc` | **重画为段落阅读**：去掉页码导航与「第 2 页 / 共 38 页」，改 `段 1…段 6` 锚点、小节正常段距；页头改 `采购公告正文 · v3 · 18 段 · 3 120 字`；批注锚点存段号 |
| 06 `material-missing` | 删掉「催一下（排队提前）」；「什么时候有」改为「不承诺具体时间 + 队列第 3 位」；附件说明改成 `附件 N（M 页）` 命名 |
| 07 `peers-cases` | 我方行「我方」标记；脚注与右栏去掉「我们中了 N 条」类汇总，换成区间/中位/档位 |
| 08 `peers-empty` | 原文排队去掉 ETA |
| **09 `detail-excluded`（新）** | `excluded` 独立第四态：红底「不适合投标」+ **两条排除项只显示条文本身**（不带段号/来源，因为 `blockers[]` 是字符串数组、没有原文锚点）+「匹配分 54 仅供参考、不参与排序」；下一步只给「复制排除项 / 分包 / 转介绍 / 忽略」，不给「加入跟进」；顺带画出四态口径。**前提**：这一态只吃 `score.blockers[]`，而该字段今天恒空（170 条有效评分里 77 条为空、band=reject 的 123 条也没写 blockers），所以它是提示词修复后才可能出现的目标形态 |
| **10 `attachments`（新）** | 附件 tab：`附件 1（12 页）· 招标文件` 与只有序号的 `附件 2（38 页）`；PDF 预览的分页明确标成 `附件 2 · 第 2 页 / 共 38 页`；右栏说明「附件 tab 与原文段头共用一套渲染、哈希文件名不上界面」 |

## 2. 首屏为什么这么排

1. **先事实、后判断、再动作，正好一个阅读顺序。** 标题行下面第一句话回答「这是什么」：采购人 + 标的 + 预算 + 地区 + 报名/投标截止，缺的字段在句子里直接显形（`未公布` 虚线）。这句话由模板 + 白名单字段拼（NOTES §3.3 已写成实现约束，不走模型），所以每个数都能指回字段。
2. **判断只给一个结论，理由拆成 7 格。** 判断行（建议投标 + 82/100 较强 + 置信高 + 剩 7 天）是结论，7 维条（品类 25 / 技术 20 / 规模 15 / 地域 10 / 资质 15 / 客户 10 / 时间 5，权重来自服务端 rubric）是「凭什么」；弱项用橙底数与短 bar 自己跳出来。没有分项时整排留虚线空 track 并写「未评分 / 评分失败」，不显示 0 分。硬性资格不满足时走第四态「不适合投标」，不压进「放弃」。
3. **下一步只有一条，且带截止与卡点。** 决策区最后一行是单个动作（例：「3 天内报名（12-11 17:00 截止）；缺《建筑机电安装三级》→ 走联合体或分包，先确认允许分包」），右侧两个按钮。紧迫度只用投标截止，报名截止作为独立事实列在关键事实与判断行右侧，缺报名截止不改话术。

配套：右栏（跨 tab 常驻）放「同档中标记录 → 关键事实 → 原文与附件三态」，切到招标原文时判断上下文不丢；时间线折叠进团队详评、标题行报数，有未读公告更正时自动展开一次并标「未读」（预算或截止被改了不能只藏在折叠里）。

## 3. 数据侧还缺什么（按重要性）

1. **中标 / 成交的结构化数据与接口**：中标人全名（+ 是否我方）、中标价、结果公告日、采购人、品类、地区、金额档、公告 URL。现在只有 `SimilarCase{title,similarity,summary}`，撑不起「同档中标同行」这张表。
2. **关键事实进契约**：采购方式 95/95、品类 94/95、采购人/地区 93/95、项目编号 66/95、截止 53/95、报名截止 46/95、预算 45/95、代理机构 34/95、品牌 5/95、标书文件 0/95 都已量过，但 `Tender / TenderDetail` 里没有字段；并且每项需要原因码（来源未提供 / 阶段未公布 / 未获取）。
3. **排除项的内容与锚点**：① `blockers[]` 现在几乎恒空 —— 现网 170 条有效评分里 77 条为空、band=reject 的 123 条也没写 blockers，需要提示词修（硬性资格不满足 → blockers，信息缺口 → risks），否则 reject 与 excluded 分不开；② 要让排除项指回原文（显示「段 N」），需要新增 `blocker.source = {kind:'paragraph', seq:N}`，这一批契约里没有。
4. **评分 rubric 口径对齐**：稿子的 7 维（25/20/15/10/15/10/5）与 `model.ts` 的 `scoreLocally`（30/15/15/15/10/10/5，键名也不同）不是一套；`dimensions[].key` 没有稳定枚举。界面只读 `max` 与 `rubricVersion`。
5. **原文的段落级数据**：实测 `page` 恒为 0，界面按段读；需要 `paragraphs[]`（或 `text` 带 `seq / startOffset`），否则批注锚点挂不住（排除项另需 `blocker.source`，见上一条）。
6. **原文抓取状态**：是否在试点范围、队列位次、失败原因码（不承诺 ETA，但位次要真实）。
7. **时间线未读**：`readAt / unread` + `versions[].changedFields` 在条目上透出。
8. **附件元数据**：`pageCount`、可选 `displayName`（`attachmentName` 已砍）、0 附件的原因码、解析状态。
9. **评分失败的结构化 error code**（超时 / 额度 / 文档不可读 / 模型异常）。
10. **我方主体标识**（公司名或统一社会信用代码下发），中标同行判断「这是不是我们」不能靠字符串匹配。

## 4. PR 与 checks

- PR：https://github.com/YueDJ/SparkiiDesktop-Pi/pull/97 —— **同一个 PR 直接更新**（没有另开），只含 `docs/design/radar-detail-decision/` 三个文档，无 `apps/`、`packages/` 改动。
- 检查 `test`：**FAILURE**，与本次改动无关（PR 只含 docs）。失败点是 `packages/agent-host/test/tool-registry.test.ts`（6 条 path fence）、`apps/desktop/test/update/service.test.ts`（2 条）、`apps/desktop/test/update/snapshot.test.ts`（1 条），本轮还夹了一条 `apps/desktop/test/memory-truth-batch.test.ts` 的 flake；`main` 最近 5 次运行（#92–#96，含已合并 PR）同样是这些用例失败，属 main 上既有问题，需单独修。仓库没有只跑 docs 的 job，所以 docs-only PR 也会带上整条 `pnpm test`。
- 不生成 shots PNG（按决定 10），HTML 自带的 `?shot=<screen>` 可以随时出单屏图。
