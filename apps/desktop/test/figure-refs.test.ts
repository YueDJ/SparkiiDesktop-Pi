/**
 * P1b 图引用解析 / 删除引用（纯函数）。
 *
 * 屏幕上的「图节点数」「按版本读哪条路径」「删除引用删哪一段」都从这一份映射来；
 * 三种写法（`figures/`、`./figures/`、带 title）必须归一成同一个 pipeline 名字。
 */
import { describe, expect, it } from 'vitest';
import {
  collectFigureRefs,
  parseFigureRef,
  removeFigureRef,
  uniqueFigurePaths,
} from '../agents/bid-writing/surface/figure-refs.js';

describe('figure-refs', () => {
  it('三种成品图写法归一成同一个 name / workspace path', () => {
    for (const src of ['figures/arch.png', './figures/arch.png', 'figures/arch.png']) {
      const ref = parseFigureRef(src);
      expect(ref).toMatchObject({ name: 'arch', path: 'output/figures/arch.png', kind: 'figure' });
    }
    expect(parseFigureRef('output/figures/arch.png')?.path).toBe('output/figures/arch.png');
    expect(parseFigureRef('figures/中文 名.png')?.name).toBe('中文 名');
  });

  it('pending / 外链不请求字节；正文其它图片走 manuscript 路径', () => {
    expect(parseFigureRef('pending:营业执照')).toMatchObject({ kind: 'pending', path: null });
    expect(parseFigureRef('https://example.com/a.png')).toMatchObject({ kind: 'external', path: null });
    expect(parseFigureRef('assets/photo.png')).toMatchObject({
      kind: 'asset',
      path: 'output/manuscript/assets/photo.png',
    });
  });

  it('collectFigureRefs 保序、去重路径，title / 尖括号写法都能识别', () => {
    const markdown = [
      '![一](figures/a.png "标题")',
      '![二](./figures/b.png)',
      '![三](<figures/c.png>)',
      '![四](figures/a.png)',
      '![素材](pending:营业执照)',
    ].join('\n');
    const refs = collectFigureRefs([markdown]);
    expect(refs.map((ref) => ref.name)).toEqual(['a', 'b', 'c', 'a', 'pending:营业执照']);
    expect(uniqueFigurePaths(refs)).toEqual([
      'output/figures/a.png',
      'output/figures/b.png',
      'output/figures/c.png',
    ]);
  });

  it('删除引用只删那一条，压缩多余空行，不动其它正文', () => {
    const markdown = '# 章\n\n前文\n\n![一](figures/a.png)\n\n![二](figures/b.png)\n\n后文';
    const next = removeFigureRef(markdown, 'figures/a.png');
    expect(next).not.toContain('figures/a.png');
    expect(next).toContain('figures/b.png');
    expect(next).toContain('前文');
    expect(next).toContain('后文');
    expect(next).not.toMatch(/\n{3,}/);
  });
});
