/**
 * 图头三段开关（P0-item 106）——标题关、单位开、类型标签关。
 *
 * 真机错法：① 图内左上印「总体技术架构」，图下题注又印「图 8-1 总体技术架构」，同一句话说两遍；
 * ② 一刀切把右上「单位：台（个/套）」也关掉了，读者看「419、376、264」不知道是台、是个还是套。
 * 现在三段各自独立：标题默认关（题注承担）、单位默认开（量纲是信息）、类型标签默认关（内部术语）。
 * 结构图没有单位这个概念：Unit 段传 undefined，按类型各自决定有没有这一区，不为统一硬塞。
 */
import { describe, it, expect } from 'vitest';
import { normalizeSpec } from '../agents/bid-writing/surface/figure-converter.js';
import { FIGURE_HTML_MAX_HEIGHT, FIGURE_HTML_WIDTH, toHtml } from '../agents/bid-writing/surface/figure-html.js';
import { LINE, headOf, headerHeight } from '../shared/figures/figure-frame.js';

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
  categories: ['智能电表', '热水表', '二氧化碳传感器'],
  series: [{ name: '本项目配置数量', values: [419, 122, 38] }],
};

const GANTT = {
  type: 'gantt' as const,
  title: '项目实施进度计划',
  source: '表 8-2',
  unit: 'week',
  tasks: [
    { name: '需求确认', start: '第1周', duration: '2周' },
    { name: '深化设计', start: '第3周', duration: '4周' },
  ],
};

describe('图头三段：标题关 / 单位开 / 类型标签关', () => {
  it('结构图：三段全不印（没有单位概念，不硬塞类型名）', () => {
    const figure = toHtml(normalizeSpec(ARCH)!);
    expect(figure.html).not.toContain('class="hd"');
    expect(figure.html).not.toContain('class="ttl"');
    expect(figure.html).not.toContain('class="kind"');
    expect(figure.width).toBe(FIGURE_HTML_WIDTH);
    // 版心宽是硬口径：图头去掉、图也不会缩到不满版心。
    expect(figure.html).toContain(`width:${FIGURE_HTML_WIDTH}px`);
  });

  it('数据图：默认印右上单位、不印标题、不印类型名', () => {
    const html = toHtml(normalizeSpec(BAR)!).html;
    expect(html).toContain('<div class="kind">单位：台（个/套）</div>');
    expect(html).not.toContain('class="ttl"');
    expect(html).not.toContain('柱状图');
    // 只印右上标签时靠右（`.hd.r`），不是孤零零贴左边。
    expect(html).toContain('class="hd r"');
  });

  it('甘特图的 unit 是时间轴粒度，不当量纲印出来', () => {
    const html = toHtml(normalizeSpec(GANTT)!).html;
    expect(html).not.toContain('单位：');
    expect(html).not.toContain('甘特图');
    expect(html).not.toContain('class="hd"');
  });

  it('三段各有一个独立开关：标题、单位、类型名可以只要其中任意一段', () => {
    // 只开单位（默认）
    const unitOnly = toHtml(normalizeSpec(BAR)!).html;
    expect(unitOnly).toContain('单位：台（个/套）');
    // 单位关掉 → 图头整块不出
    const noUnit = toHtml(normalizeSpec({ ...BAR, showInnerUnit: false })!).html;
    expect(noUnit).not.toContain('单位：');
    expect(noUnit).not.toContain('class="hd"');
    // 单位关、类型名开 → 印「柱状图」
    const kindOn = toHtml(normalizeSpec({ ...BAR, showInnerUnit: false, showInnerKind: true })!).html;
    expect(kindOn).toContain('<div class="kind">柱状图</div>');
    // 标题开 → 印标题，单位仍在
    const titleOn = toHtml(normalizeSpec({ ...BAR, showInnerTitle: true })!).html;
    expect(titleOn).toContain('<div class="ttl">主要设备数量</div>');
    expect(titleOn).toContain('单位：台（个/套）');
    // 结构图开类型名 → 印「架构图」（默认关，显式开才印）
    const archKind = toHtml(normalizeSpec({ ...ARCH, showInnerKind: true })!).html;
    expect(archKind).toContain('<div class="kind">架构图</div>');
  });

  it('高度跟着实际印出的图头走：标题行 18、标签行 16，折行标题更高', () => {
    const off = toHtml(normalizeSpec(ARCH)!); // 结构图默认无图头
    const on = toHtml(normalizeSpec({ ...ARCH, showInnerTitle: true })!);
    const archHead = headOf({ showInnerTitle: true }, undefined, '架构图');
    expect(archHead).toEqual({ title: true, label: null });
    expect(on.height - off.height).toBe(headerHeight(ARCH.title, FIGURE_HTML_WIDTH, archHead));
    expect(on.height - off.height).toBe(LINE.title + 21);

    const longTitle = '很长的图内标题'.repeat(5); // 35 个汉字 → 在 487px 里折成两行
    expect(
      headerHeight(longTitle, FIGURE_HTML_WIDTH, { title: true, label: null }),
    ).toBeGreaterThan(headerHeight(ARCH.title, FIGURE_HTML_WIDTH, { title: true, label: null }));

    // 数据图默认只有一行标签（`LINE.kind` + `HEAD_BOX`），比「标签 + 标题」矮。
    //
    // 但**总高不会因此变大**：数据图的绘图区是按「整图落在类型上限内」反向预算的
    // （`figure-chart-html.ts` 的 `bodyBudgetOf()`），印了右上单位，绘图区就矮一个图头，
    // 整图高度保持不变——这是设计，不是漏算（藏了单位就多给图 37px）。
    // 所以这里判的是「图头确实进了预算」，而不是「总高差 37」：
    //   ① 标签真的印出来；② 不印标签时 svg 主体**正好高出**一个图头；③ 总高不变且不超上限。
    const bar = toHtml(normalizeSpec(BAR)!);
    const barNoHead = toHtml(normalizeSpec({ ...BAR, showInnerUnit: false })!);
    const barHead = { title: false, label: '单位：台（个/套）' } as const;
    const headBox = headerHeight(BAR.title, FIGURE_HTML_WIDTH, barHead);
    expect(headBox).toBe(LINE.kind + 21);
    expect(bar.html).toContain('<div class="kind">单位：台（个/套）</div>');
    expect(barNoHead.html).not.toContain('class="kind"');
    const svgHeight = (html: string) => {
      const match = /<svg[^>]*\sheight="([0-9]+)"/.exec(html);
      return match ? Number(match[1]) : Number.NaN;
    };
    expect(svgHeight(barNoHead.html) - svgHeight(bar.html)).toBe(headBox);
    expect(bar.height).toBe(barNoHead.height);
    expect(bar.height).toBeLessThanOrEqual(FIGURE_HTML_MAX_HEIGHT);
    // 两块都不印时高度是 0：不把图头留成空白。
    expect(headerHeight(BAR.title, FIGURE_HTML_WIDTH, { title: false, label: null })).toBe(0);
  });

  it('占位图不受影响：素材名 + 「素材占位」都照印', async () => {
    const { renderPlaceholderHtml } = await import('../shared/figures/figure-placeholder.js');
    const html = renderPlaceholderHtml('企业营业执照').html;
    expect(html).toContain('class="ttl"');
    expect(html).toContain('素材占位');
  });
});
