/**
 * 导出前的**正文体检**（只报不删）——每条规则一条单测。
 *
 * 病灶来自真机：`12-建设方案-实施运维保障.md` 里躺着「正文约 1150 字…要不要我把
 * 没有正文的章节批量退回 todo？」+ 交付清单，`09-…md` 里有「具体清单见表：主要
 * 设备清单」这类病句。排版管得住版面，管不住内容，所以这里把「这段该不该写进
 * 标书」变成可检查的规则：每条命中都要带**章名 + 行号 + ≤40 字片段**，供人直接
 * 跳过去改。**绝不动正文**（正文是作者的稿子）。
 *
 * 每条规则 ≥2 个正例 + ≥1 个反例；反例专门盯误伤（「如需要，我方可在 7 日内到场」
 * 是正经标书话，不能报）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  boilerplateFindings,
  blockingFindings,
  dialogueFindings,
  emptyChapterFindings,
  figureDupFindings,
  manuscriptHealthFindings,
  manuscriptHealthWarnings,
  noSourceFindings,
  numberConflictFindings,
  pathFindings,
  placeholderLeakFindings,
  selfRefFindings,
  severityCounts,
  type HealthChapter,
  type ManuscriptFinding,
} from '../agents/bid-writing/surface/manuscript-health.js';
import { buildExportChapters } from '../agents/bid-writing/surface/export-sections.js';
import type { Chapter } from '../agents/bid-writing/surface/project-store.js';

/** 把若干正文行拼成一个章节（行号从 1 开始，首行即第 1 行）。 */
function chapter(title: string, lines: string[]): HealthChapter {
  return { title, markdown: lines.join('\n') };
}

function codes(findings: ManuscriptFinding[]): string[] {
  return findings.map((finding) => finding.code);
}

describe('DIALOGUE：对话/元叙述口气', () => {
  it('「要不要我…」这类反问进正文就报（高）', () => {
    const [finding, ...rest] = dialogueFindings(
      chapter('实施计划与项目管理', [
        '## 8.14 实施计划与项目管理',
        '',
        '**进度控制。** 以三级计划管理。',
        '**一个提醒**：要不要我把没有正文的章节批量退回 `todo`？',
      ]),
    );
    expect(rest).toEqual([]);
    expect(finding.code).toBe('DIALOGUE');
    expect(finding.severity).toBe('high');
    expect(finding.chapter).toBe('实施计划与项目管理');
    expect(finding.line).toBe(4);
    expect(finding.excerpt).toContain('要不要我');
  });

  it('模型自我汇报的口气（我已/本轮/TODO/以下是）都算对话', () => {
    const found = dialogueFindings(
      chapter('t', [
        '我已按你说的补齐了 8.5 的小节。',
        '本轮共改了 3 个块。',
        'TODO: 等客户确认工期',
        '以下是本章正文。',
      ]),
    );
    expect(found.map((f) => f.line)).toEqual([1, 2, 3, 4]);
    expect(new Set(codes(found))).toEqual(new Set(['DIALOGUE']));
  });

  it('误伤反例：正经标书里的「如需要/如需…请…」不报', () => {
    expect(
      dialogueFindings(
        chapter('t', [
          '如需要，我方可在 7 日内到场支援。',
          '如需现场勘察，应提前 3 个工作日书面报备。',
          '如需进一步细化接口点表，请在开工前给出确认意见。',
          '按招标文件要求，我方将在合同签订后 5 个工作日内进场。',
        ]),
      ),
    ).toEqual([]);
  });

  it('误伤反例：正文里引用的 `待办`（工单模块功能名）不报', () => {
    expect(dialogueFindings(chapter('t', ['工单中心按「待办—处理中—已完成」三态流转。']))).toEqual([]);
  });
});

describe('PATHS：散文里的裸工作区路径', () => {
  it('output/figures/*.json 与 .drawio 源文件都报（高）', () => {
    const found = pathFindings(
      chapter('能耗与环境管理', [
        '图源写在 output/figures/fig-energy-flow.json 里。',
        '对应的 draw.io 源是 fig-energy-flow.drawio。',
      ]),
    );
    expect(codes(found)).toEqual(['PATHS', 'PATHS']);
    expect(found[0].severity).toBe('high');
    expect(found[0].line).toBe(1);
  });

  it('`依据：input/…docx` 这种内部资料路径也报（交件里不该出现内部路径）', () => {
    const found = pathFindings(
      chapter('t', ['……（依据：input/投标要求.txt，一、3 项目建设内容）。']),
    );
    expect(codes(found)).toEqual(['PATHS']);
  });

  it('反例：图片块与 {{fig:}}/{{tab:}} 引用里的路径是正当写法', () => {
    expect(
      pathFindings(
        chapter('t', [
          '![能耗数据采集链路](figures/fig-energy-flow.png)',
          '链路结构见 {{fig:fig-energy-flow.png}}。',
          '设备清单见 {{tab:能耗计量与环境监测设备清单}}。',
          '| 设备 | 数量 |',
        ]),
      ),
    ).toEqual([]);
  });
});

describe('SELFREF：自我指涉/交付说明', () => {
  it('「本章约 N 字」「共 N 小节」报（高）', () => {
    const found = selfRefFindings(chapter('能耗与环境管理', ['`，正文约 1150 字，共 5 个小节。']));
    expect(codes(found)).toEqual(['SELFREF']);
    expect(found[0].severity).toBe('high');
  });

  it('「已写入」「未改动他人字段」报（高）', () => {
    const found = selfRefFindings(
      chapter('t', ['已写入 10-建设方案-业务模块.md。', '块已应用，未改动他人字段。']),
    );
    expect(found.map((f) => f.line)).toEqual([1, 2]);
  });

  it('反例：描述交付物的正经叙述不报', () => {
    expect(
      selfRefFindings(
        chapter('t', ['本章共分五节论述总体架构。', '我方已按投标文件要求提交全部资格证明文件。']),
      ),
    ).toEqual([]);
  });
});

describe('NO_SOURCE：数字没有出处', () => {
  it('散文段落里 ≥2 个带单位的数字、无依据无图表引用 → 报（中）', () => {
    const [finding, ...rest] = noSourceFindings(
      chapter('能耗与环境管理', [
        '### 8.5.4 环境管理与超标处置闭环',
        '',
        '温湿度 264 个、二氧化碳 38 个点位覆盖门诊候诊区、病房，卫生间监测及除臭 48 套监测氨气。',
      ]),
    );
    expect(rest).toEqual([]);
    expect(finding.code).toBe('NO_SOURCE');
    expect(finding.severity).toBe('medium');
    expect(finding.line).toBe(3);
    expect(finding.excerpt.length).toBeLessThanOrEqual(40);
  });

  it('规格段落（台/套/对）没有出处也报', () => {
    expect(
      codes(
        noSourceFindings(chapter('t', ['本项目配置串口服务器 6 台、无线网桥 25 对，均随平台统一供货。'])),
      ),
    ).toEqual(['NO_SOURCE']);
  });

  it('反例：带「依据：」的段落不报', () => {
    expect(
      noSourceFindings(
        chapter('t', ['项目配置智能电表 419 台、温控面板 376 台（依据：input/投标要求.txt，一、3）。']),
      ),
    ).toEqual([]);
  });

  it('反例：引用了图表、或只有 1 个数字的段落不报', () => {
    expect(
      noSourceFindings(
        chapter('t', [
          '各类设备的数量分布见 {{fig:fig-energy-devices.png}}：智能电表 419 台、水表 66 台。',
          '本项目配置串口服务器 6 台，承担协议转换与断线缓存。',
        ]),
      ),
    ).toEqual([]);
  });
});

describe('FIG_DUP：与图表重复的叙述', () => {
  const table = [
    '| 序号 | 设备名称 | 数量 | 单位 |',
    '| --- | --- | --- | --- |',
    '| 1 | 智能电表 | 419 | 台 |',
    '| 2 | 温控面板 | 376 | 台 |',
    '| 3 | 客流量监测 | 48 | 套 |',
    '| 4 | 除臭装置 | 48 | 套 |',
    '| 5 | 热成像相机 | 8 | 路 |',
    '| 6 | 边缘盒子 | 1 | 台 |',
  ];

  it('正文逐条罗列表里已有的 ≥5 类目与数值 → 报（低）', () => {
    const found = figureDupFindings(
      chapter('t', [
        ...table,
        '',
        '主要设备为智能电表 419 台、温控面板 376 台、客流量监测 48 套、除臭装置 48 套、热成像相机 8 路、边缘盒子 1 台。',
      ]),
    );
    expect(codes(found)).toEqual(['FIG_DUP']);
    expect(found[0].severity).toBe('low');
    expect(found[0].line).toBe(10);
  });

  it('跨章重复也算（表在 8.5、复述在 8.3）', () => {
    const found = figureDupFindings(
      chapter('t', ['主要设备为智能电表 419 台、温控面板 376 台、客流量监测 48 套、除臭装置 48 套、热成像相机 8 路。']),
      [chapter('能耗与环境管理', table)],
    );
    expect(codes(found)).toEqual(['FIG_DUP']);
  });

  it('反例：叙述性段落（不是逐条罗列）不报', () => {
    expect(
      figureDupFindings(
        chapter('t', [
          ...table,
          '',
          '计量点位按「总表—分项分楼—分户重点设备」三级布点，点位命名与 BIM 构件编码一一对应。',
        ]),
      ),
    ).toEqual([]);
  });
});

describe('NUM_CONFLICT：前后数字不一致（只报候选）', () => {
  it('同一指标在不同章节数值不同 → 报（高）', () => {
    const found = numberConflictFindings([
      chapter('总体技术架构', ['项目配置智能温控面板 376 台。']),
      chapter('能耗与环境管理', ['项目配置智能温控面板 264 台。']),
    ]);
    expect(codes(found)).toEqual(['NUM_CONFLICT']);
    expect(found[0].severity).toBe('high');
    expect(found[0].excerpt).toContain('温控面板');
  });

  it('同一指标数值一致 → 不报', () => {
    expect(
      numberConflictFindings([
        chapter('总体技术架构', ['项目配置智能温控面板 376 台。']),
        chapter('能耗与环境管理', ['项目配置智能温控面板 376 台。']),
      ]),
    ).toEqual([]);
  });

  it('反例：不同指标用了同一个数字 → 不报', () => {
    expect(
      numberConflictFindings([
        chapter('t', ['三层交换机 6 台。']),
        chapter('u', ['串口服务器 6 台。']),
      ]),
    ).toEqual([]);
  });
});

describe('EMPTY_CHAPTER：章有标题无正文', () => {
  it('只有块锚点/标题的章 → 报（中，行号 0）', () => {
    const found = emptyChapterFindings([
      chapter('项目整体建设方案', ['<!-- block:blk-8 -->', '', '## 8 项目整体建设方案']),
      chapter('能耗与环境管理', ['## 8.5 能耗与环境管理', '', '本模块以新增表具构建三级计量体系。']),
    ]);
    expect(found).toHaveLength(1);
    expect(found[0].chapter).toBe('项目整体建设方案');
    expect(found[0].line).toBe(0);
    expect(found[0].severity).toBe('medium');
  });

  it('反例：有正文的章不报', () => {
    expect(emptyChapterFindings([chapter('t', ['## 8.5', '', '正文一句。'])])).toEqual([]);
  });
});

describe('PLACEHOLDER_LEAK：残留占位语法', () => {
  it('散文里漏出的 pending: 报（中），并标记为阻断', () => {
    const found = placeholderLeakFindings(
      chapter('能耗与环境管理', ['节能效果验收记录见 pending:节能效果验收截图。']),
    );
    expect(codes(found)).toEqual(['PLACEHOLDER_LEAK']);
    expect(found[0].blocking).toBe(true);
    expect(blockingFindings(found)).toHaveLength(1);
  });

  it('空的 {{fig:}}/{{tab:}} 引用报（中）', () => {
    const found = placeholderLeakFindings(chapter('t', ['结构见 {{fig:}}。', '清单见 {{tab:}}。']));
    expect(found.map((f) => f.line)).toEqual([1, 2]);
  });

  it('反例：图片块里的 pending: 是 P2b 的正当占位语法，不报', () => {
    expect(
      placeholderLeakFindings(
        chapter('t', ['![企业营业执照](pending:企业营业执照?建议：A4 彩色扫描 300dpi)']),
      ),
    ).toEqual([]);
  });
});

describe('BOILERPLATE：空话密度（只提示）', () => {
  it('高频空话扎堆的段落 → 报（低）', () => {
    const found = boilerplateFindings(
      chapter('t', ['我方高度重视本项目，切实强化组织保障，全力确保工期，深入扎实推进各项工作。']),
    );
    expect(codes(found)).toEqual(['BOILERPLATE']);
    expect(found[0].severity).toBe('low');
  });

  it('反例：有具体措施的段落不报', () => {
    expect(
      boilerplateFindings(
        chapter('t', ['实行「自检—互检—专检」三道检验加采购人/监理验收，隐蔽工程拍照留证后签认。']),
      ),
    ).toEqual([]);
  });
});

describe('汇总：结构化输出、可定位、不改正文', () => {
  const polluted = chapter('实施计划与项目管理', [
    '<!-- block:blk-8-14 -->',
    '## 8.14 实施计划与项目管理',
    '',
    '**进度控制。** 以三级计划管理，周例会比对计划与实际。',
    '',
    '`，正文约 1150 字，五个小节：8.5.1 三级计量体系与设备配置。',
    '- `output/figures/fig-energy-devices.json` — chart-bar，11 个类目全部按你给的原文数字。',
    '- `project.json` — 8.5 现为 `draft`（本来已是，未改动他人字段）。',
    '图源在 output/figures/fig-energy-flow.json 里，没有写进图片块。',
    '**一个提醒**：要不要我把没有正文的章节批量退回 `todo`，让界面进度和实际产出对齐？',
  ]);

  it('每条命中都带 code/severity/chapter/line/excerpt，片段 ≤40 字', () => {
    const findings = manuscriptHealthFindings([polluted]);
    expect(findings.length).toBeGreaterThanOrEqual(5);
    for (const finding of findings) {
      expect(['high', 'medium', 'low']).toContain(finding.severity);
      expect(finding.chapter).toBe('实施计划与项目管理');
      expect(finding.line).toBeGreaterThan(0);
      expect(finding.excerpt.length).toBeLessThanOrEqual(40);
      expect(finding.message).toContain('《实施计划与项目管理》');
      expect(finding.suggestion.length).toBeGreaterThan(0);
    }
    // 三类病各来一条：自我指涉、裸路径、对话口气。
    expect(codes(findings)).toEqual(expect.arrayContaining(['SELFREF', 'PATHS', 'DIALOGUE']));
    expect(findings[0].severity).toBe('high');
  });

  it('按严重度分档计数（横幅用），按 高→中→低 排序', () => {
    const findings = manuscriptHealthFindings([polluted]);
    const counts = severityCounts(findings);
    expect(counts.high + counts.medium + counts.low).toBe(findings.length);
    const rank = { high: 0, medium: 1, low: 2 } as const;
    const ranks = findings.map((finding) => rank[finding.severity]);
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
  });

  it('string[] 告警是这些命中的一行话版本（旧界面照旧能用）', () => {
    const warnings = manuscriptHealthWarnings([polluted]);
    expect(warnings).toHaveLength(manuscriptHealthFindings([polluted]).length);
    expect(warnings.some((warning) => warning.includes('要不要我把没有正文的章节'))).toBe(true);
  });

  it('干净正文一条都不报', () => {
    expect(
      manuscriptHealthWarnings([chapter('实施计划', ['### 8.14.1 实施阶段划分', '', '按 28 周分六段实施。'])]),
    ).toEqual([]);
  });

  it('导出体检带上结构化 findings，且不删正文', async () => {
    const chapters: Chapter[] = [{ id: '8.14', title: '实施计划与项目管理', file: '12-建设方案-实施运维保障.md' }];
    const built = await buildExportChapters(chapters, async () => polluted.markdown);
    expect(built.chapters).toHaveLength(1);
    // 只报不改：交给编译器的正文仍是原样（含那段聊天话）。
    expect(built.chapters[0].markdown).toContain('要不要我把没有正文的章节批量退回');
    expect(built.findings.some((finding) => finding.code === 'DIALOGUE')).toBe(true);
    expect(built.warnings).toHaveLength(built.findings.length);
  });
});

describe('提示层：只往正文写标书语言', () => {
  const root = join(__dirname, '..');
  const system = readFileSync(join(root, 'agents/bid-writing/agent/prompts/system.md'), 'utf8');
  const skill = readFileSync(join(root, 'agents/bid-writing/agent/skills/chapter_draft/SKILL.md'), 'utf8');

  it('system.md 明确正文只写标书语言、块只能写进所属章', () => {
    expect(system).toContain('只往正文写标书语言');
    expect(system).toContain('不写进正文文件');
    expect(system).toContain('块只能写进它所属章节的正文文件');
  });

  it('chapter_draft/SKILL.md 同样的约束（总结/清单/待办不进正文）', () => {
    expect(skill).toContain('正文里只有标书语言');
    expect(skill).toContain('一律不进正文文件');
    expect(skill).toContain('归属不符的块会被界面拒绝应用');
  });
});
