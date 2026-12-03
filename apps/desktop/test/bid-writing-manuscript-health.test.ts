/**
 * P0 回归：导出体检里的**正文健康检查**（只报不删）。
 *
 * 已经躺在盘上的聊天话要让人看见才删得掉：`12-建设方案-实施运维保障.md` 里那段
 * 「正文约 1150 字…要不要我把没有正文的章节批量退回 todo？」+ 交付清单曾原样印进
 * PDF 第 18 页。这里钉住三类命中、告警带章名/行号/片段、以及**不自动删正文**。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  healthReasonOf,
  manuscriptHealthHits,
  manuscriptHealthWarnings,
} from '../agents/bid-writing/surface/manuscript-health.js';
import { buildExportChapters } from '../agents/bid-writing/surface/export-sections.js';
import type { Chapter } from '../agents/bid-writing/surface/project-store.js';

/** 真机那段的形状（截取，保留三类病症）。 */
const POLLUTED_CHAPTER = {
  title: '实施计划与项目管理',
  markdown: [
    '<!-- block:blk-8-14 -->',
    '## 8.14 实施计划与项目管理',
    '',
    '**进度控制。** 以三级计划管理，周例会比对计划与实际。',
    '',
    '<!-- block:blk-8-5 -->',
    '`，正文约 1150 字，五个小节：8.5.1 三级计量体系与设备配置。',
    '- `output/figures/fig-energy-devices.json` — chart-bar，11 个类目全部按你给的原文数字。',
    '- `project.json` — 8.5 现为 `draft`（本来已是，未改动他人字段）。',
    '图源在 output/figures/fig-energy-flow.json 里，没有写进图片块。',
    '**一个提醒**：要不要我把没有正文的章节批量退回 `todo`，让界面进度和实际产出对齐？',
  ].join('\n'),
};

describe('正文健康检查：三类命中', () => {
  it('对话/操作口气', () => {
    expect(healthReasonOf('**一个提醒**：要不要我把没有正文的章节批量退回 `todo`？')).toBe('dialog');
    expect(healthReasonOf('我已按你说的补齐了 8.5 的小节。')).toBe('dialog');
    expect(healthReasonOf('本轮共改了 3 个块。')).toBe('dialog');
    expect(healthReasonOf('TODO: 等客户确认工期')).toBe('dialog');
    expect(healthReasonOf('如需进一步细化，请告知。')).toBe('dialog');
  });

  it('散文里的裸工作区路径（图片块位置不算）', () => {
    expect(healthReasonOf('图源写在 output/figures/fig-energy-flow.json 里。')).toBe('path');
    expect(healthReasonOf('对应的 draw.io 源是 fig-energy-flow.drawio。')).toBe('path');
    // 正当写法：图片块与图/表引用里的路径。
    expect(healthReasonOf('![能耗数据采集链路](figures/fig-energy-flow.png)')).toBeNull();
    expect(healthReasonOf('链路结构见 {{fig:fig-energy-flow.png}}。')).toBeNull();
    expect(healthReasonOf('| 设备 | 数量 |')).toBeNull();
  });

  it('交付说明清单（bullet + 文件路径 + 说明）', () => {
    expect(healthReasonOf('- `output/figures/fig-energy-devices.json` — chart-bar，11 个类目。')).toBe('delivery-list');
    expect(healthReasonOf('1. `project.json` — 8.5 现为 `draft`。')).toBe('delivery-list');
  });

  it('正经标书正文一条都不报', () => {
    for (const line of [
      '**质量管理。** 实行"自检—互检—专检"三道检验加采购人/监理验收。',
      '如需现场勘察，应提前 3 个工作日书面报备。',
      '### 8.14.1 实施阶段划分',
      '<!-- block:blk-8-14 -->',
      '',
    ]) expect(healthReasonOf(line)).toBeNull();
  });
});

describe('正文健康检查：告警可定位、不改正文', () => {
  it('告警带章名、行号与 ≤40 字片段（三类病各取首条样例）', () => {
    const [warning, ...rest] = manuscriptHealthWarnings([POLLUTED_CHAPTER]);
    expect(rest).toEqual([]);
    expect(warning).toContain('《实施计划与项目管理》');
    expect(warning).toContain('疑似非标书语言 5 处');
    expect(warning).toContain('第 7 行');
    expect(warning).toContain('正文约 1150 字');
    expect(warning).toContain('第 8 行');
    expect(warning).toContain('第 10 行');
    expect(warning).toContain('对话/操作口气');
    expect(warning).toContain('交付说明清单');
    expect(warning).toContain('工作区文件路径');
    expect(warning).toContain('等 5 处');
    const hits = manuscriptHealthHits(POLLUTED_CHAPTER);
    expect(hits.map((hit) => hit.reason)).toEqual(['dialog', 'delivery-list', 'delivery-list', 'path', 'dialog']);
    expect(hits.some((hit) => hit.snippet.includes('要不要我把没有正文的章节'))).toBe(true);
    for (const hit of hits) expect([...hit.snippet].length).toBeLessThanOrEqual(40);
  });

  it('干净正文不产生告警', () => {
    expect(manuscriptHealthWarnings([{ title: '实施计划', markdown: '### 8.14.1\n\n按 28 周实施。' }])).toEqual([]);
  });

  it('导出体检会带上这条告警（buildExportChapters 合并进 warnings）', async () => {
    const chapters: Chapter[] = [{ id: '8.14', title: '实施计划与项目管理', file: '12-建设方案-实施运维保障.md' }];
    const built = await buildExportChapters(chapters, async () => POLLUTED_CHAPTER.markdown);
    expect(built.chapters).toHaveLength(1);
    // 不自动删：交给编译器的正文仍然是原样（含那段聊天话）。
    expect(built.chapters[0].markdown).toContain('要不要我把没有正文的章节批量退回');
    expect(built.warnings.some((w) => w.includes('正文体检：《实施计划与项目管理》'))).toBe(true);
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
