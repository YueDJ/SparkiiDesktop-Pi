/**
 * 图内标题（P0-item 106）——默认不印，题注承担标题。
 *
 * 真机错法：图内左上印「总体技术架构」，图下题注又印「图 8-1 总体技术架构」，同一句话说两遍。
 * 开关（spec.showInnerTitle）默认关；关掉时标题区高度必须是 0（不留空白），宽度仍是版心。
 */
import { describe, it, expect } from 'vitest';
import { normalizeSpec } from '../agents/bid-writing/surface/figure-converter.js';
import { FIGURE_HTML_WIDTH, toHtml } from '../agents/bid-writing/surface/figure-html.js';
import { LINE, headerHeight } from '../shared/figures/figure-frame.js';

const ARCH = {
  type: 'architecture' as const,
  title: '总体技术架构',
  layout: 'TB' as const,
  nodes: [
    { id: 'view', label: '展示层', group: '展示层', items: ['综合管理驾驶舱', 'BIM 三维孪生场景'] },
    { id: 'app', label: '应用层', group: '应用层', items: ['能耗与环境管理', '设备全生命周期'] },
  ],
  edges: [{ from: 'view', to: 'app' }],
};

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

describe('图内标题：默认不印，题注承担标题', () => {
  it('结构图默认不印图内标题，宽度仍是版心', () => {
    const figure = toHtml(normalizeSpec(ARCH)!);
    expect(figure.html).not.toContain('class="hd"');
    expect(figure.html).not.toContain('class="ttl"');
    expect(figure.width).toBe(FIGURE_HTML_WIDTH);
    // 版心宽是硬口径：标题去掉、图也不会缩到不满版心。
    expect(figure.html).toContain(`width:${FIGURE_HTML_WIDTH}px`);
  });

  it('数据图默认不印图内标题', () => {
    const figure = toHtml(normalizeSpec(BAR)!);
    expect(figure.html).not.toContain('class="ttl"');
  });

  it('显式开关（spec.showInnerTitle）打开时才印，且高度多出标题区', () => {
    const off = toHtml(normalizeSpec(ARCH)!);
    const on = toHtml(normalizeSpec({ ...ARCH, showInnerTitle: true })!);
    expect(on.html).toContain('<div class="ttl">总体技术架构</div>');
    const head = headerHeight(ARCH.title, FIGURE_HTML_WIDTH, true);
    expect(head).toBeGreaterThan(0);
    expect(on.height - off.height).toBe(head);
    const longTitle = '很长的图内标题'.repeat(5); // 35 个汉字 → 在 487px 里折成两行
    const wrapped = headerHeight(longTitle, FIGURE_HTML_WIDTH, true);
    expect(wrapped).toBeGreaterThan(head); // 标题折行时标题区跟着长
    // 关掉的标题区高度是 0：不留空白。
    expect(headerHeight(ARCH.title, FIGURE_HTML_WIDTH, false)).toBe(0);
    expect(head).toBe(LINE.title + 21);
  });

  it('占位图不受影响：素材名照印（那是图的唯一标识）', async () => {
    const { renderPlaceholderHtml } = await import('../shared/figures/figure-placeholder.js');
    expect(renderPlaceholderHtml('企业营业执照').html).toContain('class="ttl"');
  });
});
