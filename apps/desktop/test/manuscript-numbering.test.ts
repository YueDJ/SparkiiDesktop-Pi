/**
 * 编号口径（I4）：图号只依赖「章号 + 块序 + 图块存在」。
 *
 * 缺第 2 张图时，第 3 张仍是 `图 5-3` —— 旧契约「没嵌进来的图不占号」已推翻；
 * `numberCaptions` 也不再接收 `imageExists`（那是第二套口径的入口）。
 */
import { describe, it, expect } from 'vitest';
import { numberCaptions } from '../shared/manuscript/numbering.js';
import { parseManuscript } from '../shared/manuscript/parse.js';
import { resolveStructure, unresolvedFigureBlocks } from '../shared/manuscript/resolve.js';

const CHAPTER = {
  title: '5 建设方案',
  number: 5,
  markdown: [
    '![第一张](figures/fig-1.png)',
    '',
    '![第二张](figures/fig-2.png)',
    '',
    '![第三张](figures/fig-3.png)',
    '',
    '表：设备清单',
    '',
    '| 序号 | 设备 |',
    '| --- | --- |',
    '| 1 | 交换机 |',
  ].join('\n'),
};

describe('图号不随字节成败漂移', () => {
  it('缺第 2 张图，第 3 张仍是「图 5-3」', () => {
    const blocks = parseManuscript([CHAPTER]);
    const numbering = numberCaptions(blocks);
    expect(numbering.figures.map((figure) => figure.label)).toEqual(['图 5-1', '图 5-2', '图 5-3']);
    expect(numbering.tables.map((table) => table.label)).toEqual(['表 5-1']);

    const hasBytes = (name: string) => name !== 'fig-2';
    const missing = unresolvedFigureBlocks(blocks, numbering, (entry) => hasBytes(entry.name), () => '缺 PNG');
    expect(missing.map((figure) => figure.label)).toEqual(['图 5-2']);
    expect(numbering.figures.map((figure) => figure.label)).toEqual(['图 5-1', '图 5-2', '图 5-3']);
  });

  it('numberCaptions 只收一个参数（imageExists 已删除）', () => {
    expect(numberCaptions.length).toBe(1);
    const blocks = parseManuscript([CHAPTER]);
    // 就算旧调用方硬塞第二参，编号也不看它。
    const legacy = (numberCaptions as unknown as (b: typeof blocks, o?: unknown) => ReturnType<typeof numberCaptions>)(
      blocks,
      { imageExists: () => false },
    );
    expect(legacy.figures).toHaveLength(3);
  });

  it('resolveStructure 的 figures 与编号表逐项相等（同一张表）', () => {
    const structure = resolveStructure([CHAPTER]);
    expect(structure.figures.map(({ name, label, chapter, seq }) => ({ name, label, chapter, seq }))).toEqual([
      { name: 'fig-1', label: '图 5-1', chapter: 5, seq: 1 },
      { name: 'fig-2', label: '图 5-2', chapter: 5, seq: 2 },
      { name: 'fig-3', label: '图 5-3', chapter: 5, seq: 3 },
    ]);
    expect(structure.tables.map((table) => table.label)).toEqual(['表 5-1']);
  });
});
