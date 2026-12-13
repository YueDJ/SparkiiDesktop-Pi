/**
 * PNG / draw.io 派生键（任务 §2 / 设计 I6）。
 *
 * 正例：写进去能读回来；`mxfile` 与 `sparkii` 两段 tEXt **并存**（前者给 draw.io 编辑，
 * 后者给管线判出处）。反例：没有 `sparkii` / 结构坏了 / JSON 坏了 / 字段缺一
 * 一律 `null` —— 「没有可判定的出处」与 manual 同一处置，绝不猜。
 */
import { describe, expect, it } from 'vitest';
import {
  embedFigureProvenance,
  embedTextChunk,
  hasDrawioSource,
  isPng,
  readDrawioProvenance,
  readFigureProvenance,
  readTextChunk,
  withDrawioProvenance,
} from '../shared/artifacts/figure-provenance.js';
import { fakePng, fakePngWithMxfile, fakePngWithProvenance } from './support/fake-png.js';

const PROVENANCE = { specHash: 'abc123', printProfile: '1803px@300dpi', renderer: 'electron-offscreen' };

describe('PNG tEXt 派生键', () => {
  it('写进去能逐字读回来', () => {
    const png = embedFigureProvenance(fakePng(), PROVENANCE);
    expect(isPng(png)).toBe(true);
    expect(readFigureProvenance(png)).toEqual(PROVENANCE);
  });

  it('两段 tEXt 并存：mxfile 保留，sparkii 追加，互不覆盖', () => {
    const withMxfile = fakePngWithMxfile('drawio-xml');
    expect(hasDrawioSource(withMxfile)).toBe(true);
    expect(readFigureProvenance(withMxfile)).toBeNull();
    const both = embedFigureProvenance(withMxfile, PROVENANCE);
    expect(hasDrawioSource(both)).toBe(true);
    expect(readTextChunk(both, 'mxfile')).toBe('drawio-xml');
    expect(readFigureProvenance(both)).toEqual(PROVENANCE);
  });

  it('反例：没有 sparkii ⇒ null；坏 PNG / 坏 JSON / 缺字段 ⇒ null', () => {
    expect(readFigureProvenance(fakePng())).toBeNull();
    expect(readFigureProvenance(Buffer.from('not a png'))).toBeNull();
    expect(readFigureProvenance(null)).toBeNull();
    const brokenJson = embedTextChunk(fakePng(), 'sparkii', '{not-json');
    expect(readFigureProvenance(brokenJson)).toBeNull();
    const missingField = embedTextChunk(fakePng(), 'sparkii', JSON.stringify({ specHash: 'x' }));
    expect(readFigureProvenance(missingField)).toBeNull();
    const emptyHash = embedTextChunk(
      fakePng(),
      'sparkii',
      JSON.stringify({ specHash: '', printProfile: 'p', renderer: 'r' }),
    );
    expect(readFigureProvenance(emptyHash)).toBeNull();
  });

  it('keyword 必须完整命中：`sparkiix` 不算', () => {
    const lookalike = embedTextChunk(fakePng(), 'sparkiix', JSON.stringify(PROVENANCE));
    expect(readFigureProvenance(lookalike)).toBeNull();
  });

  it('fakePngWithProvenance 与 embed 口径一致', () => {
    expect(readFigureProvenance(fakePngWithProvenance(PROVENANCE))).toEqual(PROVENANCE);
  });
});

describe('.drawio 出处标记（一行 XML 注释）', () => {
  it('打了标记能读回 specHash，且不重复叠加', () => {
    const xml = '<mxfile><diagram/></mxfile>';
    const marked = withDrawioProvenance(xml, { specHash: 'abc123' });
    expect(readDrawioProvenance(marked)).toEqual({ specHash: 'abc123' });
    const again = withDrawioProvenance(marked, { specHash: 'abc123' });
    expect(again.match(/sparkii-provenance/g)).toHaveLength(1);
    expect(again).toContain('<mxfile>');
  });

  it('没有标记 / 空串 / 坏 JSON ⇒ null（= 无出处，不许被管线覆盖）', () => {
    expect(readDrawioProvenance('<mxfile/>')).toBeNull();
    expect(readDrawioProvenance('')).toBeNull();
    expect(readDrawioProvenance(null)).toBeNull();
    expect(readDrawioProvenance('<!-- sparkii-provenance: {bad} --><mxfile/>')).toBeNull();
  });
});
