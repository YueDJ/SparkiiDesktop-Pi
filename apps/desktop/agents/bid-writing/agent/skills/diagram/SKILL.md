---
name: diagram
description: 为标书技术方案生成技术图——结构图（架构/拓扑/流程/时序）与数据图（柱/线/饼/雷达/甘特）。只输出结构化图 JSON，不输出 XML、SVG、像素坐标或图片。由确定性转换器生成 .drawio 与渲染图。
---

为技术方案生成一张技术图。只输出严格 JSON（不输出 Markdown、注释或额外文字）。

## 结构图（架构/拓扑/流程/时序）

{
  "type": "architecture",
  "title": "系统总体架构",
  "layout": "TB",
  "nodes": [
    { "id": "app", "label": "应用层", "group": "应用层", "items": ["运维门户", "移动应用"], "icon": "app" },
    { "id": "plat", "label": "平台层", "group": "平台层", "items": ["数据汇聚", "服务网关"], "icon": "server" }
  ],
  "edges": [{ "from": "plat", "to": "app", "label": "提供服务" }],
  "style": { "palette": "blue", "language": "zh-CN" }
}

规则：
- type 取 architecture / topology / flowchart / sequence；layout 取 TB 或 LR；
- 不要给像素坐标，节点位置由布局器统一排布；group 相同的节点归为同一分层；
- 中文标签必须准确、精炼；icon 取 draw.io 技术图形库语义名；
- 这是技术结构图，不是文生图；不要输出任何图片或图像描述。

## 数据图（柱 / 折线 / 饼 / 雷达）与甘特图

数据图的**每个数都必须来自材料**（`input/` 文件、知识库、前面的表格），
并把出处在 `source` 里写清楚。模型自己估的数（“大概 80%”“行业平均”）不许入图。

柱状图（`stacked: true` 变堆叠；`unit` 显示在右上角，`showValues` 默认 true）：
{
  "type": "chart-bar",
  "title": "主要设备供货能力对比",
  "unit": "台（套）",
  "source": "表 2-1 主要设备清单",
  "categories": ["服务器", "存储阵列", "核心交换机"],
  "series": [
    { "name": "我方供货", "values": [48, 26, 32] },
    { "name": "竞品 A", "values": [41, 30, 24] }
  ]
}

折线图（同柱状图的字段；`smooth` 默认 false，投标图一般是直线）：
{ "type": "chart-line", "title": "近六个月系统可用率趋势", "unit": "%", "source": "input/requirements.json",
  "categories": ["1 月", "2 月"], "series": [{ "name": "核心业务系统", "values": [99.92, 99.95] }] }

饼图（`donut: true` 是环图，内环放合计；每片自动带百分比）：
{ "type": "chart-pie", "title": "项目投资构成", "unit": "万元", "source": "表 3-2 投资估算表",
  "items": [{ "name": "硬件设备", "value": 1860 }, { "name": "软件开发", "value": 1240 }] }

雷达图（`indicators` 的 `max` 是满分，图上会标“满分 N”；至少 3 个指标）：
{ "type": "chart-radar", "title": "技术能力自评", "source": "评分办法第 3.2 条技术分项",
  "indicators": [{ "name": "系统集成能力", "max": 10 }, { "name": "数据治理能力", "max": 10 }, { "name": "运维保障能力", "max": 10 }],
  "series": [{ "name": "我方自评", "values": [9.5, 8.8, 9] }] }

甘特图（`start` 写 `"第3周"` 或 `"2026-04-01"`；`duration` 写 `"2周"` / `"3天"` / 天数；
`milestone: true` 画成菱形里程碑；`unit: "week"`/`"month"` 指定横轴粒度，不写就自动）：
{
  "type": "gantt",
  "title": "项目实施进度计划",
  "source": "input/requirements.json 交付期要求",
  "unit": "week",
  "tasks": [
    { "name": "项目启动与调研", "start": "第1周", "duration": "1周", "group": "准备阶段" },
    { "name": "方案评审通过", "start": "第3周", "duration": "0天", "group": "准备阶段", "milestone": true }
  ]
}

数据图规则：
- **必须写 `source`**（`"表 2-1 主要设备清单"` / `"input/requirements.json"` / `"我方近三年业绩统计"`）；
  它印在图右下角，缺了导出体检会报“数据图…未注明数据来源”；
- 只给材料里有的数：没有的数就**别写**（不要补 0、不要插值、不要“大约”）；
  系列 `values` 与 `categories` 一一对应，点数不够的类目留空不画；
- 类目名、系列名用中文短语（≤8 字最好），单位写进 `unit`，不要写进每个数值里；
- **纵轴缺省从 0 起**（柱和线一样）：不要为了让波动“好看”去截轴；确实要截断就显式写
  `"axis": { "min": 99.25 }`，转换器会在图内印「纵轴自 99.25 起」——截断必须读者看得见，
  否则评标专家会把 99.9~100 的可用率读成剧烈波动；
- 饼图：占比 < 8% 的小扇区会自动并成一个「其他 X%」并在图例里列明细，这是有意的（小扇区贴标签必然相互踩）；
  别自己写“其他”（写了就变成两个其他）；
- 数值按原值显示（超过 3 位小数会自动截到 2 位），不要自己换算成“万”“%”再入图；
- 黑白打印也要读得懂：不同系列自带纹理/线型/点形，所以系列名必须写清（图例会印出来）；
- 图**不要**在脚注里写“N 个系列”“N 个类目”这类统计；图上只留右下角的「数据来源：…」。

## 出图与引用（所有类型通用）

- 渲染出的图写进正文时用图片块 `![系统总体架构](figures/x.png)` 独占一行：`alt` 就是图题，
  导出时自动变成 `图 {章}-{序} 系统总体架构`；正文提到这张图时写 `{{fig:x}}`，不要手写图号。
- 不要输出 draw.io XML、SVG、像素坐标或任何图片描述——转换器负责画。
