/**
 * B7 / 附录 E：交付闸门与 `FIGURE_UNRESOLVED` 体检**同一判据**。
 *
 * - 缺字节的图块 ⇒ `compileDocx` 返回 `{ok:false, code:'FIGURE_UNRESOLVED', figures}`；
 * - 体检用 `unresolvedFigureBlocks` 的同一次计算结果（不是第二套判断）；
 * - 缺图不占号的旧契约已推翻：缺第 2 张，第 3 张仍是「图 1-3」。
 */
import { describe, it, expect } from 'vitest';
import { compileDocx } from '../electron/main/security/docx-compile-service.js';
import { resolveStructure, unresolvedFigureBlocks } from '../shared/manuscript/resolve.js';
import { figureUnresolvedFindings, blockingFindings } from '../agents/bid-writing/surface/manuscript-health.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9nYQAAAABJRU5ErkJggg==',
  'base64',
);

const SECTIONS = [{
  title: '5 建设方案',
  number: 5,
  markdown: [
    '![第一张](figures/fig-1.png)',
    '',
    '![第二张（缺字节）](figures/fig-2.png)',
    '',
    '![第三张](figures/fig-3.png)',
  ].join('\n'),
}];

/** 只有第 1、3 张有字节：第 2 张缺。 */
const IMAGES = [
  { ref: 'figures/fig-1.png', data: PNG },
  { ref: 'figures/fig-3.png', data: PNG },
];

describe('缺字节 ⇒ 导出被拦并列清单', () => {
  it('返回 FIGURE_UNRESOLVED + 哪张图/哪一章/什么原因，不出 docx', async () => {
    const r = await compileDocx(SECTIONS, IMAGES, '投标文件');
    expect(r.ok).toBe(false);
    expect(r.code).toBe('FIGURE_UNRESOLVED');
    expect(r.docx).toBeUndefined();
    expect(r.figures).toHaveLength(1);
    expect(r.figures![0]).toMatchObject({
      name: 'fig-2',
      ref: 'figures/fig-2.png',
      label: '图 5-2',
      chapter: 5,
    });
    expect(r.figures![0].reason).toContain('figures/fig-2.png');
    // 编号不漂移：第 3 张仍占 图 5-3。
    expect(r.labels?.figures).toEqual([
      { name: 'fig-1', label: '图 5-1' },
      { name: 'fig-2', label: '图 5-2' },
      { name: 'fig-3', label: '图 5-3' },
    ]);
    // 不许用占位框冒充：失败结果里没有任何 docx 字节。
    expect(r.warnings.join('\n')).not.toContain('未出图）');
  });

  it('体检与闸门同判据：unresolvedFigureBlocks 的结果就是 FIGURE_UNRESOLVED 命中', () => {
    const structure = resolveStructure(SECTIONS);
    const hasBytes = (name: string) => name !== 'fig-2';
    const unresolved = unresolvedFigureBlocks(
      structure.blocks,
      structure.numbering,
      (entry) => hasBytes(entry.name),
      () => '没有 figures/fig-2.png 的图片字节',
    );
    expect(unresolved.map((item) => item.label)).toEqual(['图 5-2']);

    const findings = figureUnresolvedFindings(structure, hasBytes);
    expect(findings).toHaveLength(1);
    expect(findings[0].code).toBe('FIGURE_UNRESOLVED');
    expect(findings[0].severity).toBe('high');
    expect(findings[0].blocking).toBe(true);
    expect(findings[0].chapter).toContain('建设方案');
    expect(findings[0].excerpt).toContain('图 5-2');
    expect(blockingFindings(findings)).toEqual(findings);
  });

  it('不知道资产状态时体检不下结论（不能把「不知道」当缺图拦住导出）', () => {
    const structure = resolveStructure(SECTIONS);
    expect(figureUnresolvedFindings(structure, undefined)).toEqual([]);
  });
});
