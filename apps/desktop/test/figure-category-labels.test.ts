/**
 * 横轴类目名（P0-item 107）——折行，不丢字。
 *
 * 真机错法：「二氧化碳传感器」被截成「二氧化碳传感…」；评审看到省略号会以为我们漏了字。
 * 现在最多折 3 行（超了就均分），行数决定横轴标签区高度；竖排不采用（中文横排更好读）。
 */
import { describe, it, expect } from 'vitest';
import { normalizeSpec } from '../agents/bid-writing/surface/figure-converter.js';
import { CATEGORY_LABEL_MAX_LINES, chartFigure, wrapCategoryLabel } from '../agents/bid-writing/surface/figure-chart-html.js';
import { FONT } from '../shared/figures/figure-frame.js';

const BAR = {
  type: 'chart-bar' as const,
  title: '主要设备数量',
  unit: '台（个/套）',
  source: 'input/投标要求.txt 一、3 项目建设内容',
  categories: [
    '智能电表',
    '智能温控面板',
    '温湿度传感器',
    '热水表',
    '利旧水表',
    '冷水表',
    '客流监测',
    '二氧化碳传感器',
    '电梯监测',
  ],
  series: [{ name: '本项目配置数量', values: [419, 376, 264, 122, 93, 66, 48, 38, 25] }],
};

describe('横轴类目名：折行，不丢字', () => {
  const width = 44.8; // 9 个类目、版心 545px 时每个类目的标签宽

  it('「二氧化碳传感器」折成 2~3 行且一个字都不少', () => {
    const name = '二氧化碳传感器';
    const lines = wrapCategoryLabel(name, width, FONT.sub);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(lines.length).toBeLessThanOrEqual(CATEGORY_LABEL_MAX_LINES);
    expect(lines.join('')).toBe(name);
    expect(lines.join('')).not.toContain('…');
  });

  it('8 个汉字也完整显示（不超过 3 行）', () => {
    const name = '二氧化碳浓度传感器';
    const lines = wrapCategoryLabel(name, width, FONT.sub);
    expect(lines.join('')).toBe(name);
    expect(lines.length).toBeLessThanOrEqual(CATEGORY_LABEL_MAX_LINES);
  });

  it('超长名（>3 行）也不丢字：行数超上限时均分，不用省略号', () => {
    const name = '医院后勤数字孪生平台综合能耗与环境监测子系统';
    const lines = wrapCategoryLabel(name, width, FONT.sub);
    expect(lines.length).toBeLessThanOrEqual(CATEGORY_LABEL_MAX_LINES);
    expect(lines.join('')).toBe(name);
  });

  it('短名不动：一行放下就还是一行', () => {
    expect(wrapCategoryLabel('热水表', width, FONT.sub)).toEqual(['热水表']);
  });

  it('两行折出孤字时均分：「智能电表」→ 智能/电表，不是 智能电/表', () => {
    expect(wrapCategoryLabel('智能电表', width, FONT.sub)).toEqual(['智能', '电表']);
  });

  it('柱状图 svg 里没有「传感…」这类省略号截断，标签区高度随行数增长', () => {
    const short = chartFigure(normalizeSpec({ ...BAR, categories: ['热水表', '冷水表', '水表'], series: [{ name: 's', values: [1, 2, 3] }] })!);
    const long = chartFigure(normalizeSpec(BAR)!);
    expect(long.svg).not.toContain('…');
    expect(long.svg).toContain('传感器');
    expect(long.height).toBeGreaterThan(short.height);
    expect(long.height).toBeLessThanOrEqual(4000);
  });
});
