/**
 * P2a 数据图（柱/线/饼/雷达）+ 甘特图。
 *
 * 这个套件锁的是"这张图是不是按 spec 老实画出来的"：
 *  - 每类型都产出完整文档、宽度是版心、高度可推算（内容不溢出）；
 *  - 只画 spec 给的数（缺值不画、0 照画、不插值）；
 *  - 缺 `source` 不拒绝出图，但 `figureWarnings()` 必须报出来（导出体检靠它）；
 *  - 极值（空类目 / 全 0 / 单点 / 10 倍差）不抛错、不出 0×0 图；
 *  - 黑白可读的第二标识（纹理 / dash / 点形状）必须在；
 *  - 同一 spec 两次渲染同一份 HTML、同一尺寸（确定性）。
 * 真机 300ppi 样本见 `spike/p2a/out/`（不入库）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { EXPORT_PALETTE, isDataFigure, normalizeSpec, toDrawioXml } from '../shared/figures/figure-converter.js';
import { FIGURE_HTML_MAX_HEIGHT, FIGURE_HTML_WIDTH, figureWarnings, htmlRenderTarget, toHtml } from '../shared/figures/figure-html.js';
import { chartFigure, CHART_FOOTER_SUMMARY, formatValue, ganttRows, parseGanttDuration, parseGanttStart } from '../shared/figures/figure-chart-html.js';
import { FIGURE_BODY_WIDTH_PX } from '../shared/figure-print.js';

const BAR = {
  type: 'chart-bar',
  title: '主要设备供货能力对比',
  unit: '台（套）',
  source: '表 2-1 主要设备清单',
  categories: ['服务器', '存储阵列', '核心交换机', '安全网关', 'UPS 电源', '运维终端'],
  series: [
    { name: '我方供货', values: [48, 26, 32, 18, 24, 56] },
    { name: '竞品 A', values: [41, 30, 24, 22, 19, 44] },
    { name: '竞品 B', values: [36, 18, 28, 14, 21, 38] },
  ],
};

const LINE = {
  type: 'chart-line',
  title: '近六个月系统可用率趋势',
  unit: '%',
  source: 'input/requirements.json',
  categories: ['1 月', '2 月', '3 月', '4 月', '5 月', '6 月'],
  series: [
    { name: '核心业务系统', values: [99.92, 99.95, 99.9, 99.97, 99.99, 99.98] },
    { name: '一般业务系统', values: [99.5, 99.4, 99.6, 99.7, 99.65, 99.8] },
  ],
};

const PIE = {
  type: 'chart-pie',
  title: '项目投资构成',
  unit: '万元',
  source: '表 3-2 投资估算表',
  items: [
    { name: '硬件设备', value: 1860 },
    { name: '软件开发', value: 1240 },
    { name: '系统集成', value: 860 },
    { name: '实施服务', value: 520 },
    { name: '培训与文档', value: 180 },
    { name: '三年质保', value: 300 },
  ],
};

const RADAR = {
  type: 'chart-radar',
  title: '技术能力自评',
  source: '评分办法第 3.2 条',
  indicators: [
    { name: '系统集成能力', max: 10 },
    { name: '数据治理能力', max: 10 },
    { name: '安全合规能力', max: 10 },
    { name: '运维保障能力', max: 10 },
    { name: '交付响应能力', max: 10 },
  ],
  series: [{ name: '我方自评', values: [9.5, 8.8, 9.2, 9, 8.5] }],
};

const GANTT = {
  type: 'gantt',
  title: '项目实施进度计划',
  source: 'input/requirements.json 交付期要求',
  unit: 'week',
  tasks: [
    { name: '项目启动与调研', start: '第1周', duration: '1周', group: '准备阶段' },
    { name: '需求确认与方案设计', start: '第2周', duration: '1周', group: '准备阶段' },
    { name: '方案评审通过', start: '第3周', duration: '0天', group: '准备阶段', milestone: true },
    { name: '设备到货与上架', start: '第3周', duration: '1周', group: '实施阶段' },
    { name: '平台部署与参数配置', start: '第4周', duration: '2周', group: '实施阶段' },
    { name: '数据迁移与接口联调', start: '第5周', duration: '2周', group: '实施阶段' },
    { name: '试运行与性能调优', start: '第6周', duration: '2周', group: '验收阶段' },
    { name: '终验移交', start: '第8周', duration: '0天', group: '验收阶段', milestone: true },
  ],
};

const spec = (input: unknown) => {
  const normalized = normalizeSpec(input);
  if (!normalized) throw new Error('spec did not normalize');
  return normalized;
};

const ALL: Array<[string, unknown]> = [
  ['chart-bar 分组', BAR],
  ['chart-bar 堆叠', { ...BAR, stacked: true }],
  ['chart-bar 无数据标签', { ...BAR, showValues: false }],
  ['chart-line', LINE],
  ['chart-line 平滑', { ...LINE, smooth: true }],
  ['chart-pie', PIE],
  ['chart-pie 环图', { ...PIE, donut: true }],
  ['chart-radar', RADAR],
  ['gantt', GANTT],
];

describe('数据图：类型注册与出图', () => {
  it('新类型都进了 normalizeSpec 与 toHtml 的分派', () => {
    for (const [name, input] of ALL) {
      const s = spec(input);
      expect(isDataFigure(s.type), name).toBe(true);
      const figure = toHtml(s);
      expect(figure.html.startsWith('<!doctype html>'), name).toBe(true);
      expect(figure.html.trimEnd().endsWith('</html>'), name).toBe(true);
      expect(figure.width, name).toBe(FIGURE_BODY_WIDTH_PX);
      expect(figure.width, name).toBe(FIGURE_HTML_WIDTH);
      expect(figure.height, name).toBeGreaterThan(120);
      expect(figure.height, name).toBeLessThanOrEqual(FIGURE_HTML_MAX_HEIGHT);
      // 每张图都有内联 SVG 主体
      expect(figure.html, name).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
      expect(figure.html, name).toContain(spec(input).title);
    }
  });

  it('数据图不带 nodes/edges 也能归一（结构图仍要 nodes）', () => {
    const chart = normalizeSpec({ type: 'chart-bar', title: 'x', categories: ['a'], series: [{ name: 's', values: [1] }] })!;
    expect(chart.nodes).toEqual([]);
    expect(chart.edges).toEqual([]);
    expect(normalizeSpec({ type: 'architecture', title: 'x', nodes: [], edges: [] })).toBeNull();
    expect(normalizeSpec(null)).toBeNull();
  });

  it('图头与页脚沿用同一套：标题 14/700、单位在右上、来源在右下小字', () => {
    // 图头三段：标题默认关（题注承担）、单位默认开（量纲是信息）、类型名默认关。
    const off = toHtml(spec(BAR)).html;
    expect(off).not.toContain('class="ttl"');
    expect(off).toContain('单位：台（套）');
    expect(off).not.toContain('柱状图');
    const html = toHtml(spec({ ...BAR, showInnerTitle: true })).html;
    expect(html).toContain('font-size:14px');
    expect(html).toContain('font-size:12.67px');
    expect(html).toContain('font-family:"Microsoft YaHei"');
    expect(html).toContain('单位：台（套）');
    expect(html).toContain('class="hd"');
    expect(html).toContain('class="kind"');
    // 来源必须是右下角的小字：宋体 12.67px（= 9.5pt）+ 指定灰（与标题开关无关）
    expect(html).toContain('class="fsrc"');
    expect(html).toContain('font-family:"SimSun","宋体"');
    expect(html).toContain(EXPORT_PALETTE.source);
    expect(html).toContain('数据来源：表 2-1 主要设备清单');
  });

  it('颜色只来自 EXPORT_PALETTE（不另起一套色板）', () => {
    const allowed = new Set<string>([
      EXPORT_PALETTE.background, EXPORT_PALETTE.text, EXPORT_PALETTE.textSecondary, EXPORT_PALETTE.source,
      EXPORT_PALETTE.neutral.line, EXPORT_PALETTE.neutral.rule, EXPORT_PALETTE.neutral.lifeline,
      ...EXPORT_PALETTE.series,
      ...Object.values(EXPORT_PALETTE.canvas).flatMap((entry) => [entry.fill, entry.stroke, entry.text]),
      ...EXPORT_PALETTE.tones.map((tone) => tone.fill),
    ]);
    for (const [name, input] of ALL) {
      const html = toHtml(spec(input)).html;
      for (const match of html.matchAll(/#[0-9A-Fa-f]{6}/g)) {
        expect(allowed.has(match[0].toUpperCase()), `${name} 用了未登记的颜色 ${match[0]}`).toBe(true);
      }
    }
  });

  it('确定性：同一 spec 两次渲染同一份 HTML 与尺寸', () => {
    for (const [name, input] of ALL) {
      const a = toHtml(spec(input));
      const b = toHtml(spec(input));
      expect(b, name).toEqual(a);
      expect(createHash('sha256').update(a.html).digest('hex'), name)
        .toBe(createHash('sha256').update(b.html).digest('hex'));
      expect(a.html, name).not.toMatch(/Math\.random|Date\.now|performance\.now/);
    }
  });

  it('渲染口径不变：htmlRenderTarget 把版心宽拉到 1803px', () => {
    const target = htmlRenderTarget(toHtml(spec(BAR)));
    expect(Math.round(target.width * target.scale)).toBe(1803);
  });
});

describe('数据图：只画 spec 给的数', () => {
  it('缺值不画也不当 0；0 照画并标出来', () => {
    const sparse = spec({
      type: 'chart-bar',
      title: '缺值样本',
      source: 'spike',
      categories: ['甲', '乙', '丙'],
      series: [{ name: '系列', values: [0, null, 12] }],
    });
    expect(sparse.series![0].values).toEqual([0, null, 12]);
    const html = toHtml(sparse).html;
    // 0 与 12 的数值标签都在，null 的那一格不产生任何柱
    expect(html).toContain('>0</text>');
    expect(html).toContain('>12</text>');
    const rects = html.match(/<rect[^>]*fill="#(?:EFF6FF|F0FDF4|FFF7ED|E2E8F0)"/g) ?? [];
    expect(rects).toHaveLength(2);
  });

  it('数值标签按原值显示；超过 3 位小数截到 2 位', () => {
    expect(formatValue(48)).toBe('48');
    expect(formatValue(0)).toBe('0');
    expect(formatValue(1.5)).toBe('1.5');
    expect(formatValue(99.9256)).toBe('99.93');
    expect(formatValue(1234.5678)).toBe('1234.57');
    expect(formatValue(-2.5)).toBe('-2.5');
  });

  it('饼图的百分比按原值算，且合计 100%', () => {
    const html = toHtml(spec(PIE)).html;
    const percents = [...html.matchAll(/>([\d.]+)%</g)].map((m) => Number(m[1]));
    // 3.6% 与 6.0% 两个小扇区并进了「其他 9.7%」（见下面「小扇区」那条）。
    expect(percents).toHaveLength(5);
    expect(percents.every((value) => value >= 8)).toBe(true);
    expect(percents.reduce((sum, value) => sum + value, 0)).toBeCloseTo(100, 0);
    // 环比饼图多一条「合计」并在内环写总量
    const donut = toHtml(spec({ ...PIE, donut: true })).html;
    expect(donut).toContain('合计');
    expect(donut).toContain('4960');
  });

  it('雷达图带满分值标注（投标自评必须看得出 8 分是好是坏）', () => {
    const html = toHtml(spec(RADAR)).html;
    for (const indicator of RADAR.indicators) expect(html).toContain(indicator.name);
    expect(html.match(/满分 10/g)).toHaveLength(RADAR.indicators.length);
    expect(html).toContain('>9.5</text>');
  });
});

describe('数据图：黑白可读的第二标识', () => {
  it('柱/扇区用纹理（pattern），线用 dash，点用不同形状', () => {
    const bar = toHtml(spec(BAR)).html;
    expect(bar).toContain('<pattern id="pt-1"');
    expect(bar).toContain('<pattern id="pt-2"');
    expect(bar).toContain('url(#pt-1)');

    const line = toHtml(spec(LINE)).html;
    expect(line).toContain('stroke-dasharray="7 3"');
    expect(line).toMatch(/<circle[^>]*stroke=/);   // 系列 1：圆点
    expect(line).toMatch(/<rect[^>]*stroke=/);     // 系列 2：方点

    const pie = toHtml(spec(PIE)).html;
    // 饼图的第二标识是「实色 + 白色低密度斜纹」：纹理由 pieDefs 生成（ph-*），不是柱图那套 pt-*。
    expect(pie).toContain('<pattern id="ph-');
    expect(pie).toContain('url(#ph-');
    expect(pie.match(/%/g)!.length).toBeGreaterThanOrEqual(5);
  });

  it('图例里每个系列都有名字（中文图例）', () => {
    const html = toHtml(spec(LINE)).html;
    expect(html).toContain('核心业务系统');
    expect(html).toContain('一般业务系统');
  });
});

describe('数据图：来源体检（导出 warnings 的来源）', () => {
  it('缺 source 不拒绝出图，但 figureWarnings 报出来', () => {
    const noSource = { ...BAR, source: undefined };
    const s = spec(noSource);
    const figure = toHtml(s);
    expect(figure.height).toBeGreaterThan(120); // 图照画
    expect(figureWarnings(s)).toContain('数据图「主要设备供货能力对比」未注明数据来源');
    // 图上也要看得见：来源位置写「未注明」，不会悄悄留白
    expect(figure.html).toContain('数据来源：未注明');
    // 有来源时不出这条
    expect(figureWarnings(spec(BAR))).toEqual([]);
  });

  it('结构图不体检来源', () => {
    expect(figureWarnings(spec({
      type: 'architecture', title: '架构', nodes: [{ id: 'a', label: 'A' }], edges: [],
    }))).toEqual([]);
  });

  it('没有数据 / 系列点数不足也各报一条', () => {
    expect(figureWarnings(spec({ type: 'chart-bar', title: '空图', categories: [], series: [] })))
      .toEqual(['数据图「空图」未注明数据来源', '数据图「空图」没有任何数据']);
    const short = figureWarnings(spec({
      type: 'chart-line', title: '缺点', source: 'spike',
      categories: ['甲', '乙', '丙'], series: [{ name: 'A', values: [1, 2] }],
    }));
    expect(short).toHaveLength(1);
    expect(short[0]).toContain('只有 2 个数据点');
  });

  it('导出体检确实把 figureWarnings 接上了（P2：只吃管线快照，不再自读 json）', () => {
    const surface = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'index.tsx'), 'utf8');
    expect(surface.match(/figureSourceWarnings\(/g)!.length).toBeGreaterThanOrEqual(2);
    const helper = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'figure-source-warnings.ts'), 'utf8');
    // 结论来自 `pipeline` 事件里的 `task.warnings`（管线读 spec 时算好），
    // 助手不再碰 `output/figures/*.json`（第二套结论是评审 §5 第 1 行要求拆掉的）。
    expect(helper).toContain('task?.warnings');
    expect(helper).not.toContain('workspaceRead');
    expect(helper).not.toContain('normalizeSpec');
    // 数据图前端到 compileDocx 侧的 warnings 通道，不改 docx 编译器
    const compile = readFileSync(join(__dirname, '..', 'electron', 'main', 'security', 'docx-compile-service.ts'), 'utf8');
    expect(compile).not.toContain('chart-bar');
  });
});

describe('数据图：图上不印统计元信息（P2a 复核反馈 1）', () => {
  it('页脚只留数据来源，不印「N 个系列 · N 个类目」这类给开发看的数字', () => {
    for (const [name, input] of ALL) {
      const html = toHtml(spec(input)).html;
      const footer = /<div class="ftr">([\s\S]*?)<\/div><\/div><\/div>/.exec(html)?.[1] ?? '';
      expect(footer, name).not.toMatch(/个系列|个类目|个任务|个分组|个指标|项 · 合计/);
      expect(footer, name).toContain('数据来源：');
    }
    // 说明开关默认关；打开时才印（只用于调试，不进生产输出）。
    expect(CHART_FOOTER_SUMMARY).toBe(false);
  });
});

describe('数据图：饼图小扇区不打架（P2a 复核反馈 2）', () => {
  const html = () => toHtml(spec(PIE)).html;

  it('占比 < 8% 的扇区不画扇区内标签，并入「其他」并在图例列明细', () => {
    const out = html();
    expect(out).toContain('<text x="');
    expect(out).toContain('9.7%'); // 3.6% + 6.0% 合并后的标签
    expect(out).not.toMatch(/>3\.6%</); // 小扇区不再单独贴标签
    expect(out).not.toMatch(/>6\.0%</);
    // 「其他」在图例里列出明细（名称 + 原值 + 百分比）
    expect(out).toContain('· 培训与文档 180（3.6%）');
    expect(out).toContain('· 三年质保 300（6.0%）');
  });

  it('扇区用 EXPORT_PALETTE 实色（与结构图实色标签同一套），不是淡色填充', () => {
    const out = html();
    const fills = [...out.matchAll(/<path d="M[^"]*" fill="(#[0-9A-F]{6})"/g)].map((m) => m[1]);
    expect(fills.length).toBeGreaterThanOrEqual(5);
    for (const fill of fills) {
      expect(EXPORT_PALETTE.series as readonly string[]).toContain(fill);
    }
    // 灰度靠白色低密度斜纹拉亮度差（蓝/绿/橙的灰度亮度只差 4~11 级）。
    expect(out).toMatch(/<pattern id="ph-\d+"[^>]*>[^<]*<line[^>]*stroke="#FFFFFF"/);
  });

  it('大扇区（>= 8%）的百分比仍然写在扇区里', () => {
    const out = html();
    for (const percent of ['37.5%', '25.0%', '17.3%', '10.5%']) expect(out).toContain(`>${percent}</text>`);
  });
});

describe('数据图：纵轴默认 0 起，截断必须显式且图内标注（反馈 4）', () => {
  it('折线缺省纵轴 min=0（不偷偷截断）', () => {
    const out = toHtml(spec(LINE)).html;
    expect(out).toMatch(/>0<\/text>/);
    expect(out).not.toContain('纵轴自');
  });

  it('显式 axis.min 才截断，并在图内印「纵轴自 X 起」', () => {
    const out = toHtml(spec({ ...LINE, axis: { min: 99.25 } })).html;
    expect(out).toContain('纵轴自 99.25 起');
    expect(out).toMatch(/>99\.25<\/text>/); // 第一个刻度就是作者写的那个数
    expect(out).not.toMatch(/>0<\/text>/);
  });

  it('柱状图同规则：缺省 0 起，显式 axis.min 才截断并标注', () => {
    expect(toHtml(spec(BAR)).html).not.toContain('纵轴自');
    const truncated = toHtml(spec({ ...BAR, axis: { min: 10 } })).html;
    expect(truncated).toContain('纵轴自 10 起');
  });

  it('极值：全 0 的图不会被算出 1e-9 级刻度（刻度标签不跑出画布）', () => {
    const out = toHtml(spec({
      type: 'chart-bar', title: '全 0', source: 's', categories: ['甲', '乙'],
      series: [{ name: 'A', values: [0, 0] }],
    })).html;
    // 0..1 的正常区间：刻度里不会有重复的 0，也不会出现 0.00 这种
    expect([...out.matchAll(/text-anchor="end" fill="#475569">([^<]+)</g)].map((m) => m[1]))
      .toEqual(['0', '0.25', '0.5', '0.75', '1']);
  });
});

describe('数据图：极值不崩', () => {
  const extremes: Array<[string, unknown]> = [
    ['全 0', { type: 'chart-bar', title: '全 0', source: 's', categories: ['甲', '乙'], series: [{ name: 'A', values: [0, 0] }] }],
    ['空类目', { type: 'chart-bar', title: '空类目', source: 's', categories: [], series: [] }],
    ['单系列单类目', { type: 'chart-bar', title: '单点', source: 's', categories: ['仅一个'], series: [{ name: 'A', values: [7] }] }],
    ['10 倍差', { type: 'chart-bar', title: '10 倍差', source: 's', categories: ['大', '小一', '小二'], series: [{ name: 'A', values: [1000, 100, 90] }] }],
    ['折线单点', { type: 'chart-line', title: '折线单点', source: 's', categories: ['只一月'], series: [{ name: 'A', values: [3] }] }],
    ['折线全 0', { type: 'chart-line', title: '折线全 0', source: 's', categories: ['甲', '乙'], series: [{ name: 'A', values: [0, 0] }] }],
    ['饼图全 0', { type: 'chart-pie', title: '饼全 0', source: 's', items: [{ name: 'A', value: 0 }] }],
    ['饼图缺值', { type: 'chart-pie', title: '饼缺值', source: 's', items: [{ name: 'A' }, { name: 'B', value: 2 }] }],
    ['雷达 2 指标', { type: 'chart-radar', title: '雷达少', source: 's', indicators: [{ name: 'A', max: 10 }, { name: 'B', max: 10 }], series: [{ name: 'S', values: [1, 2] }] }],
    ['甘特空', { type: 'gantt', title: '甘特空', source: 's', tasks: [] }],
    ['甘特缺工期', { type: 'gantt', title: '甘特缺工期', source: 's', tasks: [{ name: '甲', start: '第1周' }] }],
    ['甘特坏日期', { type: 'gantt', title: '甘特坏日期', source: 's', tasks: [{ name: '甲', start: '下个月', duration: '?天' }] }],
  ];
  it('每种极值都能出图，且不是 0×0', () => {
    for (const [name, input] of extremes) {
      const figure = toHtml(spec(input));
      expect(figure.width, name).toBe(FIGURE_HTML_WIDTH);
      expect(figure.height, name).toBeGreaterThanOrEqual(120);
      expect(figure.html, name).toContain('<svg');
      // 空图也要有一句人话（不是一片白）
      if (name === '空类目' || name === '饼图全 0' || name === '甘特空') {
        expect(figure.html, name).toMatch(/没有[^<]*(数据|任务|类目)|至少需要/);
      }
    }
  });

  it('10 倍差也画得出小柱（比例是真的，不做非线性压缩）', () => {
    const heights = [...chartFigure(spec({
      type: 'chart-bar', title: 'x', source: 's', categories: ['大', '小一', '小二'],
      series: [{ name: 'A', values: [1000, 100, 90] }],
    })).svg.matchAll(/<rect x="[\d.]+" y="([\d.]+)" width="[\d.]+" height="([\d.]+)"/g)]
      .map((m) => Number(m[2]))
      .filter((height) => height > 0);
    expect(heights.length).toBeGreaterThanOrEqual(3);
    const sorted = [...heights].sort((a, b) => b - a);
    expect(sorted[0] / sorted[sorted.length - 1]).toBeGreaterThan(5);
  });
});

describe('甘特图：开始/工期解析与刻度', () => {
  it('start 支持 第N周 / 具体日期 / 天数', () => {
    expect(parseGanttStart('第3周', true)).toEqual({ day: 14, kind: 'week' });
    expect(parseGanttStart('3周', true)).toEqual({ day: 14, kind: 'week' });
    expect(parseGanttStart('第5天', true)).toEqual({ day: 4, kind: 'week' });
    expect(parseGanttStart('2026-04-01', true)!.kind).toBe('date');
    expect(parseGanttStart('2026/4/1', true)!.day).toBe(parseGanttStart('2026-04-01', true)!.day);
    expect(parseGanttStart('下个月', true)).toBeNull();
  });

  it('duration 支持 2周 / 3天 / 天数', () => {
    expect(parseGanttDuration('2周')).toBe(14);
    expect(parseGanttDuration('3天')).toBe(3);
    expect(parseGanttDuration('5')).toBe(5);
    expect(parseGanttDuration('')).toBe(1);
    expect(parseGanttDuration('不知道')).toBe(1);
  });

  it('8 个任务跨 8 周：横轴按周刻度、里程碑是菱形', () => {
    const html = toHtml(spec(GANTT)).html;
    expect(html.match(/>第 \d+ 周</g)).toHaveLength(8);
    for (const task of GANTT.tasks) expect(html).toContain(task.name);
    // 里程碑：菱形 path（fill = stroke = 分组色）
    expect(html.match(/<path d="M[\d.]+ [\d.]+ L[\d.]+ [\d.]+ L[\d.]+ [\d.]+ L[\d.]+ [\d.]+ Z" fill="#[0-9A-F]+"/g)).toHaveLength(2);
    // 三个分组带分组名
    expect(html).toContain('准备阶段');
    expect(html).toContain('实施阶段');
    expect(html).toContain('验收阶段');
    expect(ganttRows(spec(GANTT))).toHaveLength(8);
  });

  it('日期排期 + unit:month 走月刻度', () => {
    const dated = {
      type: 'gantt',
      title: '日期排期',
      source: '合同',
      unit: 'month',
      tasks: [
        { name: '设计', start: '2026-04-01', duration: '30天' },
        { name: '开发', start: '2026-05-06', duration: '60天' },
      ],
    };
    const html = toHtml(spec(dated)).html;
    expect(html).toContain('4月');
    expect(html).toContain('5月');
  });
});

describe('数据图：不影响结构图与 .drawio', () => {
  it('数据图也给非空 .drawio 源（否则批量重渲会把它当人工替换）', () => {
    for (const [name, input] of ALL) {
      const xml = toDrawioXml(spec(input));
      expect(xml, name).toContain('<mxfile');
      expect(xml, name).toContain('<mxCell');
    }
  });

  it('结构图渲染物与 P2a 之前一致（走老分支，没被数据图改动波及）', () => {
    const arch = toHtml(spec({
      type: 'architecture',
      title: '系统总体架构',
      layout: 'TB',
      nodes: [
        { id: 'a', label: '应用层', group: '应用层' },
        { id: 'b', label: '平台层', group: '平台层' },
      ],
      edges: [{ from: 'b', to: 'a', label: '提供服务' }],
    })).html;
    // 架构图自本批起走等宽分层带（owner 定档 A），仍然是结构图那一套：层名色块 + 层间箭头。
    expect(arch).toMatch(/class="fig banded equal( |")/);
    expect(arch).toContain('class="chip"');
    expect(arch).toMatch(/class="conn( |")/);
    expect(arch).not.toContain('class="body chart"');
  });
});
