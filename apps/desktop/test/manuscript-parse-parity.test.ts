/**
 * Q3 / 附录 C5：块边界 parity（防假绿）。
 *
 * serialize 只吃 blocks、不吃原始字节；round-trip 必须逐字节还原（CRLF 折叠是唯一
 * 允许的变化）。mutate 测试改一个块的内容，锚点写法与周边空白变体必须原样保持。
 */
import { describe, it, expect } from 'vitest';
import {
  normalizeNewlines,
  parseBlocks,
  serializeBlocks,
} from '../shared/manuscript/parse.js';
import { parseBlocks as legacyParseBlocks } from '../agents/bid-writing/surface/block-merge.js';

const LF = [
  '前言（第一个锚点之前的正文）',
  '',
  '<!-- block:blk-5-1 -->',
  '第一块正文，行尾有空格   ',
  '',
  '',
  '<!--block:blk-5-2-->',
  '第二块正文',
  '  <!-- block:blk-5-3 -->',
  '第三块正文',
  '',
].join('\n');

const CRLF = LF.replace(/\n/g, '\r\n');

describe('块边界 parse/serialize', () => {
  it('round-trip 字节不变（LF 夹具严格相等）', () => {
    expect(serializeBlocks(parseBlocks(LF))).toBe(LF);
  });

  it('CRLF 夹具：折叠成 LF 后其余字节一个不改', () => {
    expect(serializeBlocks(parseBlocks(CRLF))).toBe(normalizeNewlines(CRLF));
    expect(normalizeNewlines(CRLF)).toBe(LF);
  });

  it('锚点写法原样保留（带空格 / 不带空格 / 缩进）', () => {
    const anchors = parseBlocks(LF).map((block) => block.anchor);
    expect(anchors).toEqual([
      '<!-- block:blk-5-1 -->',
      '<!--block:blk-5-2-->',
      '<!-- block:blk-5-3 -->',
    ]);
  });

  it('块边界与三方合并的旧入口逐项一致（只吃同一份边界）', () => {
    const shared = parseBlocks(LF).map(({ id, content }) => ({ id, content }));
    expect(shared).toEqual(legacyParseBlocks(LF));
  });

  it('mutate：改一个块的内容，锚点与周边空白变体逐字保持', () => {
    const blocks = parseBlocks(LF);
    const target = blocks.find((block) => block.id === 'blk-5-2')!;
    target.content = target.content.replace('第二块正文', '第二块正文（补充）');
    const expected = LF.replace('第二块正文', '第二块正文（补充）');
    expect(serializeBlocks(blocks)).toBe(expected);
    // 再解析一次：块 id 序列不变，改的只是内容。
    expect(parseBlocks(serializeBlocks(blocks)).map((block) => block.id))
      .toEqual(parseBlocks(LF).map((block) => block.id));
    // 锚点注释字面量与改写前逐字相同。
    expect(expected.match(/<!--\s*block:[^\s>]+\s*-->/g)).toEqual(
      LF.match(/<!--\s*block:[^\s>]+\s*-->/g),
    );
  });

  it('没有锚点的正文：不造块（调用方自己决定兜底），也不丢原文', () => {
    expect(parseBlocks('没有任何锚点的正文\n第二行')).toEqual([]);
  });

  it('手工合成的块仍按老口径写出锚点（不要求原文）', () => {
    expect(serializeBlocks([{ id: 'blk-1', content: '内容一' }])).toBe('<!-- block:blk-1 -->\n内容一\n');
  });
});
