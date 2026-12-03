/**
 * `docx-format-profile` — 默认中文投标规格 + `kind:'format'` 条目的映射。
 *
 * 规则：能识别的覆盖默认值；识别不了的原样进 `unresolved`，不许猜。
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_BID_PROFILE,
  resolveProfile,
} from '../electron/main/security/docx-format-profile.js';

describe('默认中文投标规格', () => {
  it('与 spike 样张逐项一致', () => {
    expect(DEFAULT_BID_PROFILE.font).toEqual({
      ascii: 'Times New Roman',
      eastAsia: '宋体',
      hAnsi: 'Times New Roman',
    });
    expect(DEFAULT_BID_PROFILE.bodySizeHalfPt).toBe(24);
    expect(DEFAULT_BID_PROFILE.line).toBe(360);
    expect(DEFAULT_BID_PROFILE.lineRule).toBe('auto');
    expect(DEFAULT_BID_PROFILE.firstLineChars).toBe(200);
    expect(DEFAULT_BID_PROFILE.page).toEqual({ width: 11906, height: 16838, orientation: 'portrait' });
    expect(DEFAULT_BID_PROFILE.margins).toEqual({
      top: 1440, right: 1440, bottom: 1440, left: 1797, header: 851, footer: 992, gutter: 0,
    });
    expect(DEFAULT_BID_PROFILE.headingSizesHalfPt).toEqual({ h1: 32, h2: 28, h3: 24 });
    expect(DEFAULT_BID_PROFILE.figureNumbering).toBe('1-1');
  });

  it('题注间距与图表后的正文间距是可配置项（不是写死的两个数字）', () => {
    // 图题 6pt/12pt，表题 12pt/6pt，表格与后续正文之间 12pt。
    expect(DEFAULT_BID_PROFILE.captionGap).toEqual({
      figureBefore: 120, figureAfter: 240, tableBefore: 240, tableAfter: 120,
    });
    expect(DEFAULT_BID_PROFILE.blockGap).toBe(240);
  });

  it('没有要求时原样返回默认值，unresolved 为空', () => {
    const resolved = resolveProfile(undefined);
    expect(resolved.font).toEqual(DEFAULT_BID_PROFILE.font);
    expect(resolved.bodySizeHalfPt).toBe(24);
    expect(resolved.captionGap).toEqual(DEFAULT_BID_PROFILE.captionGap);
    expect(resolved.unresolved).toEqual([]);
  });

  it('resolveProfile 不共享 captionGap 对象：改结果不会污染默认值', () => {
    const a = resolveProfile(undefined);
    a.captionGap.figureAfter = 999;
    expect(DEFAULT_BID_PROFILE.captionGap.figureAfter).toBe(240);
    expect(resolveProfile(undefined).captionGap.figureAfter).toBe(240);
  });
});

describe('resolveProfile — 识别 kind:format', () => {
  it('字体族 / 正文字号 / 行距', () => {
    const p = resolveProfile({
      items: [{ kind: 'format', text: '正文采用仿宋，小四号字，行距1.5倍' }],
    });
    expect(p.font.eastAsia).toBe('仿宋');
    expect(p.bodySizeHalfPt).toBe(24);
    expect(p.line).toBe(360);
    expect(p.lineRule).toBe('auto');
    expect(p.unresolved).toEqual([]);
  });

  it('页边距与装订线换算成 twip', () => {
    const p = resolveProfile({
      items: [{ kind: 'format', text: '页边距：上2.54cm，下2.54cm，左3.17cm，右2.54cm，装订线0.5cm' }],
    });
    expect(p.margins).toEqual({
      top: 1440, right: 1440, bottom: 1440, left: 1797, header: 851, footer: 992, gutter: 283,
    });
    expect(p.unresolved).toEqual([]);
  });

  it('图题表题字号 / 编号形式 / 页眉文字', () => {
    const p = resolveProfile({
      items: [
        { kind: 'format', text: '图题、表题使用小五号字' },
        { kind: 'format', text: '图表编号采用1.1形式' },
        { kind: 'format', text: '页眉：某某市政务云平台建设项目' },
      ],
    });
    expect(p.captionSizeHalfPt).toBe(18);
    expect(p.figureNumbering).toBe('1.1');
    expect(p.headerText).toBe('某某市政务云平台建设项目');
    expect(p.unresolved).toEqual([]);
  });

  it('表格线型：默认全框，点名「三线表」才切换', () => {
    expect(resolveProfile(undefined).tableBorderStyle).toBe('grid');
    const three = resolveProfile({ items: [{ kind: 'format', text: '表格采用三线表' }] });
    expect(three.tableBorderStyle).toBe('three-line');
    expect(three.unresolved).toEqual([]);
    // 不点名线型的句子不许把它改走。
    const other = resolveProfile({ items: [{ kind: 'format', text: '表格居中排列' }] });
    expect(other.tableBorderStyle).toBe('grid');
  });

  it('编号「图1」与「页眉注明项目名称」都能识别', () => {
    const p = resolveProfile({
      items: [
        { kind: 'format', text: '图表编号采用图1形式' },
        { kind: 'format', text: '页眉注明项目名称' },
      ],
    });
    expect(p.figureNumbering).toBe('图1');
    // 没给字面文字 → 用导出时的项目名，不编造页眉。
    expect(p.headerText).toBeUndefined();
    expect(p.unresolved).toEqual([]);
  });

  it('识别不了的条目原样进 unresolved，非 format 的条目不参与', () => {
    const p = resolveProfile({
      items: [
        { kind: 'format', text: '投标文件应装订成册' },
        { kind: 'scoring', text: '技术方案 40 分' },
        { kind: 'format', text: '正文采用黑体' },
      ],
    });
    expect(p.font.eastAsia).toBe('黑体');
    expect(p.unresolved).toEqual(['投标文件应装订成册']);
  });

  it('宽容输入：原始 JSON 文本 / items 数组都能读', () => {
    expect(resolveProfile('{"items":[{"kind":"format","text":"正文采用楷体"}]}').font.eastAsia).toBe('楷体');
    expect(resolveProfile([{ kind: 'format', text: '正文采用宋体四号' }]).bodySizeHalfPt).toBe(28);
    // 坏 JSON 不抛错，只当没有格式要求。
    expect(resolveProfile('{oops').unresolved).toEqual([]);
  });
});
