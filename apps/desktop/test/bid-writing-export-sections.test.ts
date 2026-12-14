/**
 * P0 回归：导出「一章 = 一个正文文件」。
 *
 * 真机验收（29 页里约 20 页重复正文）的病灶只有两处，两个都必须钉住：
 *  1. 多个大纲条目共用同一个 `output/manuscript/*.md`（8.3/8.4 同住一个文件、
 *     8.13~8.16 同住另一个）时，导出**按条目**读整个文件 → 同一份正文印 N 次；
 *     修法在「读什么、读几次」这一层：按 `file` 归并，一个文件只读一次、只出一个章节。
 *  2. 图号用了导出列表下标（8.3 排第 11 → `图 11-1`）；应为大纲的一级章号 `图 8-1`。
 * 外加：空标题条目不许变成空章（空标题 + 空正文的文件直接跳过并进体检）。
 */
import { describe, it, expect } from 'vitest';
import {
  buildExportChapters,
  groupChaptersByFile,
  hasExportableContent,
  pickChapterTitle,
} from '../agents/bid-writing/surface/export-sections.js';
// 章号口径只有一份（`shared/manuscript/parse.ts`），不从导出层转手。
import { topLevelChapterNumber } from '../shared/manuscript/parse.js';
import type { Chapter } from '../agents/bid-writing/surface/project-store.js';
import {
  compileDocx,
  parseManuscript,
} from '../electron/main/security/docx-compile-service.js';
import { zipText } from './zip-entry.js';

/** 1x1 transparent PNG（够用：图显示宽按 IHDR 算）。 */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9nYQAAAABJRU5ErkJggg==',
  'base64',
);

/** 出现次数（docx 里的正文是普通 `<w:t>`，一句话不会被拆开）。 */
function count(xml: string, needle: string): number {
  return xml.split(needle).length - 1;
}

const ARCH_FILE = [
  '<!-- block:blk-8-3 -->',
  '## 8.3 总体技术架构与部署设计',
  '',
  '平台采用五横两纵架构。',
  '',
  '### 8.3.1 总体技术架构',
  '',
  '![总体技术架构](figures/fig-arch.png)',
].join('\n');

const PLAN_FILE = [
  '<!-- block:blk-8-14 -->',
  '## 8.14 实施计划与项目管理',
  '',
  '建议总工期 28 周。',
].join('\n');

/** 真机验收里的那份大纲形状：26 个条目、14 个文件。 */
const REAL_SHAPE: Chapter[] = [
  { id: '1', title: '厂商报名表', file: '01-厂商报名表.md' },
  { id: '8', title: '项目整体建设方案', file: '08-建设方案-项目理解与现状.md' },
  { id: '8.1', title: '项目理解与建设目标', file: '08-建设方案-项目理解与现状.md' },
  { id: '8.2', title: '现状分析', file: '08-建设方案-项目理解与现状.md' },
  { id: '8.3', title: '总体技术架构与部署设计', file: '09-架构与孪生基座.md' },
  { id: '8.4', title: '数字孪生基座升级与BIM数据完善方案', file: '09-架构与孪生基座.md' },
  { id: '8.13', title: '信息安全与数据治理', file: '12-实施运维保障.md' },
  { id: '8.14', title: '实施计划与项目管理', file: '12-实施运维保障.md' },
  { id: '8.15', title: '培训方案', file: '12-实施运维保障.md' },
  { id: '8.16', title: '售后服务与驻场运维方案', file: '12-实施运维保障.md' },
];

const REAL_FILES: Record<string, string> = {
  '01-厂商报名表.md': '\n',
  '08-建设方案-项目理解与现状.md': '\n',
  '09-架构与孪生基座.md': ARCH_FILE,
  '12-实施运维保障.md': PLAN_FILE,
};

function reader(files: Record<string, string>, seen: string[] = []) {
  return async (file: string): Promise<string> => {
    seen.push(file);
    return files[file] ?? '';
  };
}

describe('导出章节归并（一个文件 = 一章）', () => {
  it('共用同一文件的多个条目只产出一个章节，正文与章标题都不重复', async () => {
    const seen: string[] = [];
    const built = await buildExportChapters(REAL_SHAPE, reader(REAL_FILES, seen));

    // 10 个条目、4 个文件 → 2 章（两个空文件被跳过）。
    expect(built.chapters).toHaveLength(2);
    // 每个文件只读一次：读 N 次就是导出重复正文的根源。
    expect(seen).toEqual([...new Set(seen)]);
    expect(seen).toHaveLength(4);

    const r = await compileDocx(
      built.chapters,
      [{ ref: 'figures/fig-arch.png', data: PNG }],
      '协和医院数字孪生智慧后勤平台',
    );
    expect(r.ok).toBe(true);
    const xml = zipText(r.docx!, 'word/document.xml');
    // 修复前：同一段正文按共用它的条目数印了 4 遍。
    expect(count(xml, '五横两纵')).toBe(1);
    expect(count(xml, '建议总工期 28 周')).toBe(1);
    // 章标题只当一个标题块：正文文件开头重复自己标题的那一行不再印第二遍
    // （目录行不算标题块，所以这里数 block 不数 xml）。两章 = 两个一级章头。
    const headings = parseManuscript(built.chapters).filter((b) => b.kind === 'heading');
    expect(headings.map((b) => (b.kind === 'heading' ? b.level : 0))).toEqual([1, 3, 1]);
    expect(headings.map((b) => (b.kind === 'heading' ? b.text : ''))).toEqual([
      '8.3 总体技术架构与部署设计',
      '8.3.1 总体技术架构',
      '8.14 实施计划与项目管理',
    ]);
  });

  it('图号取大纲的一级章号（8.3 → 图 8-1），不再是导出列表下标', async () => {
    const built = await buildExportChapters(
      [
        { id: '8.3', title: '总体技术架构与部署设计', file: '09-架构与孪生基座.md' },
        { id: '8.4', title: '数字孪生基座升级', file: '09-架构与孪生基座.md' },
        { id: '8.14', title: '实施计划与项目管理', file: '12-实施运维保障.md' },
      ],
      reader({
        // 共用同一个文件的条目只算一次，所以这一章是导出序列的第 1 项——旧口径会给「图 1-1」。
        '09-架构与孪生基座.md': '![总体技术架构](figures/fig-arch.png)',
        '12-实施运维保障.md': '![项目实施进度计划](figures/fig-gantt.png)',
      }),
    );
    expect(built.chapters.map((c) => c.number)).toEqual([8, 8]);

    const r = await compileDocx(
      built.chapters,
      [
        { ref: 'figures/fig-arch.png', data: PNG },
        { ref: 'figures/fig-gantt.png', data: PNG },
      ],
      '投标文件',
    );
    const xml = zipText(r.docx!, 'word/document.xml');
    // 同一个一级章里的两张图连续编号（图 8-1 / 图 8-2），章号是 8 不是下标。
    expect(xml).toContain('图 8-1');
    expect(xml).toContain('图 8-2');
    expect(xml).not.toContain('图 1-1');
    expect(xml).not.toContain('图 2-1');
  });

  it('空标题条目不产出空章：空文件跳过并进体检，有正文时用父条目标题', async () => {
    const emptyTitled: Chapter[] = [
      { id: '8', title: '项目整体建设方案', file: '08-建设方案.md' },
      { id: '8.1', title: '', file: '08-建设方案.md' },
      { id: '8.2', title: '', file: '08-建设方案.md' },
    ];
    // 还没写正文：跳过，不留一张只印着标题的空页，并在体检里点名（EMPTY_CHAPTER）。
    const blank = await buildExportChapters(emptyTitled, reader({ '08-建设方案.md': '\n' }));
    expect(blank.chapters).toEqual([]);
    expect(blank.warnings).toHaveLength(1);
    expect(blank.findings).toHaveLength(1);
    expect(blank.findings[0].code).toBe('EMPTY_CHAPTER');
    expect(blank.findings[0].severity).toBe('medium');
    expect(blank.findings[0].chapter).toBe('项目整体建设方案');
    expect(blank.warnings[0]).toContain('还没有正文');
    expect(blank.warnings[0]).toContain('项目整体建设方案');

    // 写了正文：三条空/非空标题归并成一章，标题取父条目，空标题不会各自成章。
    const written = await buildExportChapters(
      emptyTitled,
      reader({ '08-建设方案.md': '现状与目标如下。' }),
    );
    expect(written.chapters).toHaveLength(1);
    expect(written.chapters[0].title).toBe('项目整体建设方案');

    // 第二道闸：空标题连标题块都不产出（不再渲染一行空的章头）。
    const blocks = parseManuscript([{ title: '   ', markdown: '正文一句。' }]);
    expect(blocks.filter((b) => b.kind === 'heading')).toEqual([]);

    // 没有父条目时用正文文件自己的章标题（8.14 的正文躺在 8.13 的文件里）。
    expect(pickChapterTitle(
      [
        { id: '8.13', title: '信息安全与数据治理', file: '12.md' },
        { id: '8.14', title: '实施计划与项目管理', file: '12.md' },
      ],
      PLAN_FILE,
    )).toBe('8.14 实施计划与项目管理');
  });

  it('辅助口径：分组顺序、章号推导、正文有无', () => {
    expect(groupChaptersByFile(REAL_SHAPE).map((g) => g.file)).toEqual([
      '01-厂商报名表.md',
      '08-建设方案-项目理解与现状.md',
      '09-架构与孪生基座.md',
      '12-实施运维保障.md',
    ]);
    // 8.3 / 8 / 8.3.1 → 8；非编号 id、0 → null（交给导出序位兜底）。
    expect(topLevelChapterNumber('8.3')).toBe(8);
    expect(topLevelChapterNumber('8')).toBe(8);
    expect(topLevelChapterNumber('8.3.1')).toBe(8);
    expect(topLevelChapterNumber('blk-8')).toBeNull();
    expect(topLevelChapterNumber('')).toBeNull();
    expect(topLevelChapterNumber('0')).toBeNull();
    // 只有空行与块锚点 = 没写过正文。
    expect(hasExportableContent('\n')).toBe(false);
    expect(hasExportableContent('<!-- block:blk-8-3 -->\n\n')).toBe(false);
    expect(hasExportableContent('## 8.3 总体技术架构')).toBe(true);
  });

  it('没有编号的条目回落到该文件在导出序列里的位置', async () => {
    const built = await buildExportChapters(
      [
        { id: 'ch-a', title: '第一章', file: 'a.md' },
        { id: 'ch-b', title: '第二章', file: 'b.md' },
      ],
      reader({ 'a.md': '甲。', 'b.md': '乙。' }),
    );
    expect(built.chapters.map((c) => c.number)).toEqual([1, 2]);
  });
});
