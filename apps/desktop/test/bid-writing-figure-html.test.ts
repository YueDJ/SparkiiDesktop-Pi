/**
 * 结构图渲染物从手写 SVG 换成 HTML+CSS 模板（owner 方向 B）。
 *
 * 这里锁的是"排版交给浏览器"这件事本身：布局盒宽 = 版心逻辑 px（A4 版心）、
 * 高度按内容给、节点宽度按内容权重自适应（不是固定 240px）、长中文标签换行而不是溢出、
 * 四种类型各一套模板但共用一份视觉规范，并且同一 spec 两次生成同一份 HTML。
 * 真机 300ppi 出图与像素级比对见交付报告（spike/figure-html/）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeSpec, toSvg, EXPORT_PALETTE } from '../agents/bid-writing/surface/figure-converter.js';
import {
  FIGURE_HTML_MAX_HEIGHT,
  FIGURE_HTML_WIDTH,
  LR_MIN_CHANNEL,
  LR_MIN_COL,
  STRUCTURE_FOOTER_SUMMARY,
  bandsOf,
  htmlRenderTarget,
  lrPlan,
  tbPlan,
  toHtml,
  type Lane,
} from '../agents/bid-writing/surface/figure-html.js';
import { FIGURE_BODY_WIDTH_PX, FIGURE_TARGET_WIDTH_PX } from '../shared/figure-print.js';
import {
  createRenderDiagramService,
  type OffscreenRenderer,
} from '../electron/main/security/render-diagram-service.js';

const ARCH = {
  type: 'architecture' as const,
  title: '系统总体架构',
  layout: 'TB' as const,
  nodes: [
    { id: 'web', label: '主窗口工作台', group: '表现层', items: ['会话', '产物预览'] },
    { id: 'bid', label: '标书编写界面', group: '表现层', items: ['章节树 · 图表面板'] },
    { id: 'agent', label: 'bid-writing 智能体', group: '业务层', items: ['大纲 · 正文 · 图表'] },
    { id: 'conv', label: '图表转换器', group: '业务层' },
    { id: 'db', label: '本地数据库', group: '数据层', items: ['会话 · 审批 · 审计'] },
  ],
  edges: [
    { from: 'web', to: 'agent', label: 'IPC（invoke / event）' },
    { from: 'agent', to: 'db', label: 'SQLite' },
    { from: 'bid', to: 'conv' },
  ],
};

/** 两层横向：卡片能拿到 ≥ 200px，才有资格走 LR（三层以上放不下，见降级测试）。 */
const LR2 = {
  type: 'architecture' as const,
  title: '标书图形链路',
  layout: 'LR' as const,
  nodes: [
    { id: 'win', label: '主窗口 / 工作台', group: '表现层', items: ['会话 · 产物预览'] },
    { id: 'bid', label: '标书编写界面', group: '表现层', items: ['章节树 · 图表面板'] },
    { id: 'agent', label: 'bid-writing 智能体', group: '业务层', items: ['大纲 · 正文 · 图表'] },
    { id: 'conv', label: '图表转换器', group: '业务层' },
  ],
  edges: [
    { from: 'win', to: 'agent', label: 'IPC（invoke / event）' },
    { from: 'bid', to: 'agent', label: '提交图表请求' },
    { from: 'bid', to: 'conv', label: '图结构 JSON' },
    { from: 'win', to: 'conv', label: '导出请求（含章节范围与图宽）' },
  ],
};

const TOPO = {
  type: 'topology' as const,
  title: '网络拓扑',
  layout: 'TB' as const,
  nodes: [
    { id: 'fw', label: '核心防火墙', group: '安全区', items: ['双机热备'] },
    { id: 'sw1', label: '核心交换机 A', group: '核心层' },
    { id: 'sw2', label: '核心交换机 B', group: '核心层' },
    { id: 'acc', label: '接入交换机', group: '接入层', items: ['万兆上行'] },
    { id: 'srv', label: '业务服务器', group: '接入层' },
    { id: 'wifi', label: '无线控制器', group: '接入层' },
  ],
  edges: [
    { from: 'fw', to: 'sw1', label: '10G' },
    { from: 'fw', to: 'sw2', label: '10G' },
    { from: 'sw1', to: 'acc' },
    { from: 'sw2', to: 'srv' },
    { from: 'acc', to: 'wifi' },
    // 同层对等链路（没有 label：只画线不标字）
    { from: 'acc', to: 'srv' },
    // 跨层直连（隔了两层：标签前面要补目标层名）
    { from: 'fw', to: 'srv', label: '运维专线' },
  ],
};

/** 长标签场景：25-30 个汉字，正是旧 SVG 固定 240px 框会溢出的那类标签。 */
const LONG_LABEL_A = '统一身份认证与权限管理中心（含单点登录与审计）';
const LONG_LABEL_B = '数据汇聚交换平台（实时同步与离线批量并存）';
const FLOW = {
  type: 'flowchart' as const,
  title: '数据处理流程',
  layout: 'TB' as const,
  nodes: [
    { id: 'a', label: '业务系统发起数据上报请求（含附件与结构化字段）' },
    { id: 'b', label: LONG_LABEL_A },
    { id: 'c', label: LONG_LABEL_B },
    { id: 'd', label: '数据质量校验与异常回流（失败自动重试三次）' },
  ],
  edges: [
    { from: 'a', to: 'b', label: '鉴权通过' },
    { from: 'b', to: 'c', label: '落库成功' },
    { from: 'c', to: 'd', label: '质量告警' },
  ],
};

const SEQ = {
  type: 'sequence' as const,
  title: '一次导出时序',
  layout: 'TB' as const,
  nodes: [
    { id: 'u', label: '用户' },
    { id: 'ui', label: '标书面板' },
    { id: 'main', label: '主进程渲染服务' },
    { id: 'disk', label: '工作区文件' },
  ],
  edges: [
    { from: 'u', to: 'ui', label: '点击导出' },
    { from: 'ui', to: 'main', label: 'renderDiagram(html)' },
    { from: 'main', to: 'disk', label: 'writeBytes' },
    { from: 'disk', to: 'main', label: 'ok' },
    { from: 'main', to: 'ui', label: 'PNG 1803px' },
    { from: 'ui', to: 'u', label: '提示完成' },
  ],
};

const EXTREME = {
  type: 'architecture' as const,
  title: '极端长标签',
  layout: 'TB' as const,
  nodes: [
    {
      id: 'one',
      label: '省级一体化政务服务平台的统一身份认证与电子证照共享交换中枢节点（覆盖省市县三级）',
    },
  ],
  edges: [],
};

const SPECS: Array<[string, unknown]> = [
  ['architecture TB', ARCH],
  ['architecture LR', LR2],
  ['architecture LR 四层（降级）', { ...ARCH, layout: 'LR' }],
  ['topology', TOPO],
  ['flowchart', FLOW],
  ['sequence', SEQ],
  ['extreme', EXTREME],
];

const spec = (input: unknown) => {
  const normalized = normalizeSpec(input);
  if (!normalized) throw new Error('test spec did not normalize');
  return normalized;
};

describe('toHtml — 布局盒、四类模板、单一视觉规范', () => {
  it('每种类型都是完整文档，布局盒宽 = A4 版心（单一来源）', () => {
    for (const [name, input] of SPECS) {
      const figure = toHtml(spec(input));
      expect(figure.width, name).toBe(FIGURE_BODY_WIDTH_PX);
      expect(figure.width, name).toBe(FIGURE_HTML_WIDTH);
      expect(figure.height, name).toBeGreaterThan(80);
      expect(figure.height, name).toBeLessThanOrEqual(FIGURE_HTML_MAX_HEIGHT);
      expect(figure.html.startsWith('<!doctype html>'), name).toBe(true);
      expect(figure.html.trimEnd().endsWith('</html>'), name).toBe(true);
      expect(figure.html, name).toContain('<meta charset="utf-8">');
    }
  });

  it('确定性：同一个 spec 两次生成同一份 HTML 与尺寸', () => {
    for (const [name, input] of SPECS) {
      const a = toHtml(spec(input));
      const b = toHtml(spec(input));
      expect(b, name).toEqual(a);
      expect(a.html, name).not.toMatch(/Math\.random|Date\.now/);
    }
  });

  it('所有标签原样进 HTML：不截断、不省略号', () => {
    const long = toHtml(spec(FLOW)).html;
    expect(long).toContain(LONG_LABEL_A);
    expect(long).toContain(LONG_LABEL_B);
    const extreme = toHtml(spec(EXTREME)).html;
    expect(extreme).toContain(EXTREME.nodes[0].label);
    expect(extreme).not.toContain('…');
    expect(long).not.toContain('…');
  });

  it('长标签走浏览器换行：flex/max-width/overflow-wrap，没有固定节点宽', () => {
    const html = toHtml(spec(FLOW)).html;
    // 旧 SVG 的罪魁：每个节点固定 240px 宽、16px 字号、不测文字。
    expect(html).not.toMatch(/width:\s*240px/);
    expect(html).not.toMatch(/width="240"/);
    expect(html).toContain('overflow-wrap:break-word');
    expect(html).toContain('word-break:normal');
    expect(html).toContain('white-space:normal');
    // 节点/标签的文字规则里不再用 `anywhere`（它会连英文单词一起拆）；图题那一行是整宽单行，
    // 共用框里保留 `anywhere` 不在此管。
    expect(html).not.toContain('.box .t{font-size:13px;line-height:17px;font-weight:700;color:var(--ink);overflow-wrap:anywhere');
    expect(html).toContain('max-width:100%');
    // 节点宽度是 flex 权重（内容自适应），不是 px 定宽。
    expect(html).toContain('flex:');
  });

  it('视觉规范单一：字号刻度 14/13/12（梯底 12px = 9pt），颜色只来自 EXPORT_PALETTE', () => {
    for (const palette of ['blue', 'green', 'orange'] as const) {
      const html = toHtml(spec({ ...ARCH, style: { palette } })).html;
      const stroke = EXPORT_PALETTE.canvas[palette].stroke;
      const fill = EXPORT_PALETTE.canvas[palette].fill;
      expect(html, palette).toContain(stroke);
      expect(html, palette).toContain(fill);
      // 不等于本图调色板的两套颜色不许出现（四种类型共用一份规范）。
      for (const other of ['blue', 'green', 'orange'] as const) {
        if (other === palette) continue;
        expect(html, `${palette} must not use ${other}`).not.toContain(EXPORT_PALETTE.canvas[other].stroke);
      }
    }
    const html = toHtml(spec(ARCH)).html;
    // 梯底 12px（见 《视觉规范》第 2 批：图内最小字号 9pt），11.5px = 8.625pt 已被移除。
    for (const size of ['font-size:14px', 'font-size:13px', 'font-size:12px']) {
      expect(html).toContain(size);
    }
    expect(html).toContain('font-family:"Microsoft YaHei"');
  });

  it('group 相同的节点归到同一分层；无分组时按类型自己分层', () => {
    const arch = toHtml(spec(ARCH)).html;
    // 三个分组 → 三个分层标签（band chip），顺序按首次出现。
    const chips = [...arch.matchAll(/class="chip"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(chips).toEqual(['表现层', '业务层', '数据层']);
    const flow = toHtml(spec(FLOW)).html;
    // 流程图没有 group：按边的层级排（4 个节点 4 层），没有分组标签。
    expect([...flow.matchAll(/class="chip"/g)]).toHaveLength(0);
    expect(flow.match(/class="band"/g)).toHaveLength(4);
  });

  it('TB / LR 两种版式都支持（类名与连接件方向不同）', () => {
    const tb = toHtml(spec({ ...ARCH, layout: 'TB' })).html;
    const lr = toHtml(spec(LR2)).html;
    expect(tb).toMatch(/class="fig tb( |")/);
    expect(lr).toMatch(/class="fig lr( |")/);
    expect(tb).toContain('class="conn"');
    expect(lr).toContain('class="connlr"');
  });

  it('sequence 用列（grid）而不是流程图那套：参与者成列、消息成行', () => {
    const html = toHtml(spec(SEQ)).html;
    expect(html).toContain('class="fig seq"');
    expect(html).toContain('grid-template-columns');
    expect(html).toContain('class="lifeline"');
    for (const node of SEQ.nodes) expect(html).toContain(node.label);
    for (const edge of SEQ.edges) expect(html).toContain(edge.label);
    expect(html.match(/class="msg"/g)).toHaveLength(SEQ.edges.length);
  });

  it('高度随内容增长，并对超长图有上限策略', () => {
    const short = toHtml(spec({ ...SEQ, edges: SEQ.edges.slice(0, 2) }));
    const long = toHtml(spec(SEQ));
    expect(long.height).toBeGreaterThan(short.height);
    // 极端高：200 层 → 允许分栏/紧凑，但布局盒不越过上限。
    const tower = spec({
      type: 'flowchart',
      title: '超长流程',
      layout: 'TB',
      nodes: Array.from({ length: 200 }, (_, i) => ({ id: `n${i}`, label: `步骤 ${i + 1}` })),
      edges: Array.from({ length: 199 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })),
    });
    const figure = toHtml(tower);
    expect(figure.height).toBeLessThanOrEqual(FIGURE_HTML_MAX_HEIGHT);
    expect(figure.width).toBe(FIGURE_HTML_WIDTH);
  });
});

describe('渲染口径与调用点', () => {
  it('htmlRenderTarget 把版心宽拉到打印目标像素宽（口径不变）', () => {
    const figure = toHtml(spec(ARCH));
    const target = htmlRenderTarget(figure);
    expect(target.width).toBe(figure.width);
    expect(target.height).toBe(figure.height);
    expect(target.scale).toBeCloseTo(FIGURE_TARGET_WIDTH_PX / FIGURE_HTML_WIDTH, 10);
    expect(Math.round(target.width * target.scale)).toBe(FIGURE_TARGET_WIDTH_PX);
    expect(Math.round(target.height * target.scale)).toBeGreaterThan(figure.height);
  });

  it('两处标书面板调用点走 toHtml + html 字段，不再调 toSvg', () => {
    const surface = readFileSync(
      join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'index.tsx'),
      'utf8',
    );
    // 产品路径不许再出现 toSvg（历史兼容只留在 figure-converter 与老测试里）。
    expect(surface).not.toMatch(/\btoSvg\(/);
    expect(surface.match(/\btoHtml\(/g)).toHaveLength(2);
    const calls = [...surface.matchAll(/renderDiagram\(\{/g)].map((m) => surface.slice(m.index!, m.index! + 460));
    expect(calls.length).toBe(2);
    // 目标框由 toHtml 给的布局盒算（htmlRenderTarget），不是从 SVG 字串里解析。
    expect(surface.match(/const target = htmlRenderTarget\(figure\)/g)).toHaveLength(2);
    for (const call of calls) {
      expect(call).toContain('html:');
      expect(call).toContain('...target');
      expect(call).not.toContain('svg,');
    }
  });

  it('批量重渲也走 toHtml', () => {
    const batch = readFileSync(
      join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'figure-batch.ts'),
      'utf8',
    );
    expect(batch).toContain("from './figure-html.js'");
    expect(batch).toContain('toHtml(');
    expect(batch).not.toMatch(/toSvg\(/);
    expect(batch).toContain('html:');
  });
});

describe('renderDiagram 的 html 分支（兼容老 svg 调用）', () => {
  it('给了 html 就整份用它（不再套 shell）；svg 仍照旧包一遍', async () => {
    const seen: string[] = [];
    const fake: OffscreenRenderer = {
      async renderHtml(html) {
        seen.push(html);
        return Buffer.from('PNGDATA');
      },
    };
    const service = createRenderDiagramService(fake);
    const doc = '<!doctype html><html><body><div class="fig">x</div></body></html>';
    const byHtml = await service.render({
      html: doc,
      width: FIGURE_HTML_WIDTH,
      height: 200,
      scale: FIGURE_TARGET_WIDTH_PX / FIGURE_HTML_WIDTH,
    });
    expect(byHtml.ok).toBe(true);
    expect(seen[0]).toBe(doc);

    const bySvg = await service.render({ svg: '<svg width="10" height="10"></svg>' });
    expect(bySvg.ok).toBe(true);
    expect(seen[1]).toContain('<!doctype html>');
    expect(seen[1]).toContain('<svg width="10"');

    // 两个都不给：明确报错，不静默出一张空图。
    const none = await service.render({});
    expect(none.ok).toBe(false);
    expect(none.error).toContain('html or svg');
  });
});

describe('历史兼容', () => {
  it('toSvg 保留但标注仅历史兼容', () => {
    const converter = readFileSync(
      join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'figure-converter.ts'),
      'utf8',
    );
    expect(converter).toContain('仅历史兼容');
    // 老测试还用 toSvg，所以它还必须是导出的。
    expect(typeof toSvg).toBe('function');
  });
});

const countOf = (html: string, needle: string) => html.split(needle).length - 1;
/** 通道：lane 竖直不重叠、横向 offset 各不同（同层多条边不许叠在一根线上）。 */
const expectLanesApart = (lanes: Lane[], where: string) => {
  for (let i = 1; i < lanes.length; i += 1) {
    expect(lanes[i].top, `${where} lane ${i} 的 top 必须在下一条之上`).toBeGreaterThanOrEqual(
      lanes[i - 1].top + lanes[i - 1].height,
    );
  }
  expect(new Set(lanes.map((lane) => lane.offset)).size, `${where} offset 必须各不相同`).toBe(lanes.length);
};

describe('连接件：每条边都画成箭头（拓扑不再压成「关系：A → B」文字行）', () => {
  it('topology 的每条边都落到通道 lane 或层内对等链路上，页脚没有关系串', () => {
    const s = spec(TOPO);
    const html = toHtml(s).html;
    // 旧的汇总文字行：删掉。
    expect(html).not.toContain('关系：');
    expect(html).not.toContain('→');
    const bars = countOf(html, 'class="bus');
    const peers = countOf(html, 'class="peer"');
    // 同层两条（acc→wifi / acc→srv）走对等链路条，其余 5 条在两层边界的通道里。
    expect(peers).toBe(2);
    expect(bars).toBe(5);
    expect(bars + peers).toBe(s.edges.length);
  });

  it('没有 label 的边只画线不标字：说明块数量 = 有 label 的边数', () => {
    const s = spec(TOPO);
    const html = toHtml(s).html;
    const labelled = s.edges.filter((edge) => edge.label?.trim()).length;
    expect(labelled).toBe(3);
    expect(countOf(html, 'class="cap"')).toBe(labelled);
  });

  it('跨层的边在标签里补上目标层名（否则箭头会被读成只到下一层）', () => {
    const html = toHtml(spec(TOPO)).html;
    // fw（安全区）→ srv（接入层）跨过核心层。
    expect(html).toContain('接入层：运维专线');
    // 相邻层的边不加前缀。
    expect(html).toContain('>10G<');
  });

  it('每条有 label 的边都还带着自己的文字（一条边都不许丢）', () => {
    const s = spec(TOPO);
    const html = toHtml(s).html;
    for (const edge of s.edges) if (edge.label) expect(html, edge.label).toContain(edge.label);
  });

  it('多栏（超高时才分栏）也不退回文字：对等链路兜底，边仍然画出来', () => {
    const tower = spec({
      type: 'topology',
      title: '超长拓扑',
      layout: 'TB',
      nodes: Array.from({ length: 30 }, (_, i) => ({ id: `n${i}`, label: `节点 ${i + 1}` })),
      edges: Array.from({ length: 29 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}`, label: `链路 ${i + 1}` })),
    });
    const html = toHtml(tower).html;
    expect(html).not.toContain('关系：');
    expect(countOf(html, 'class="bus') + countOf(html, 'class="peer"')).toBe(tower.edges.length);
  });
});

describe('横向（LR）：卡片 ≥200px、连接段 ≥56px、标签在通道内折行、多条边错开', () => {
  const LR = () => spec(LR2);

  it('两层走 LR（不降级）：卡片 ≥ 200px、通道 ≥ LR_MIN_CHANNEL', () => {
    const s = LR();
    const bands = bandsOf(s);
    const lr = lrPlan(s, bands, s.edges);
    expect(lr.fits).toBe(true);
    expect(lr.channels).toHaveLength(bands.length - 1);
    for (const channel of lr.channels) {
      expect(channel.lanes.length, '每个边界都该有边').toBeGreaterThan(0);
      expect(channel.width).toBeGreaterThanOrEqual(LR_MIN_CHANNEL);
      // 线长 = 通道宽 − 两侧各 2px 内缩：**横向连接段最小 56px**。
      expect(channel.width - 4).toBeGreaterThanOrEqual(56);
    }
    // 卡片宽度：< 200px 就会把中文拦腰断开（「主窗口 / 工 作台」），所以是硬下限。
    for (const column of lr.columns) expect(column.width).toBeGreaterThanOrEqual(LR_MIN_COL);
    expect(LR_MIN_COL).toBe(200);
    const html = toHtml(s).html;
    expect(html).toMatch(/class="fig lr( |")/);
    for (const channel of lr.channels) {
      expect(html).toContain(`class="connlr" style="flex:0 0 ${channel.width}px"`);
    }
    // 每条边一条 lane（也就是一条横线），标签与线分处上下，不再竖排。
    expect(countOf(html, 'class="ln')).toBe(s.edges.length);
    expect(countOf(html, 'class="cap"')).toBe(s.edges.filter((edge) => edge.label).length);
    expect(html).not.toContain('writing-mode');
  });

  it('同一通道的多条边：offset 各不同、lane 竖直不重叠', () => {
    const s = LR();
    const lr = lrPlan(s, bandsOf(s), s.edges);
    const multi = lr.channels.filter((channel) => channel.lanes.length > 1);
    expect(multi.length).toBeGreaterThan(0);
    for (const channel of lr.channels) expectLanesApart(channel.lanes, `LR boundary ${channel.boundary}`);

    const tb = tbPlan(spec(ARCH), bandsOf(spec(ARCH)), spec(ARCH).edges, 1);
    const dense = [...tb.channels.values()].filter((channel) => channel.lanes.length > 1);
    expect(dense.length).toBeGreaterThan(0);
    for (const [boundary, channel] of tb.channels) expectLanesApart(channel.lanes, `TB boundary ${boundary}`);
  });

  it('标题能整行装下就锁成一行：不为了凑行把词拆开', () => {
    const html = toHtml(LR()).html;
    // 卡片 240px 时这些标题都装得下 → nowrap。
    expect(html).toContain('<div class="t nowrap">主窗口 / 工作台</div>');
    expect(html).toContain('<div class="t nowrap">bid-writing 智能体</div>');
  });

  it('标签过长（>10 汉字）在通道内折行：不截断、不加省略号', () => {
    const long = '图表渲染服务（同步返回 PNG 并写入工作区产物目录）';
    const s = spec({
      type: 'architecture',
      title: '长标签横向',
      layout: 'LR',
      nodes: [
        { id: 'a', label: '编排层', group: '编排层' },
        { id: 'b', label: '渲染层', group: '渲染层' },
      ],
      edges: [{ from: 'a', to: 'b', label: long }],
    });
    const html = toHtml(s).html;
    expect(html).toContain(long);
    expect(html).not.toContain('…');
    const lr = lrPlan(s, bandsOf(s), s.edges);
    const lane = lr.channels[0].lanes[0];
    expect(lane.lines).toBeGreaterThan(1);
    // 折行后仍在通道能装的范围内（lane 高度就是标签行加线）。
    expect(lr.channels[0].height).toBeGreaterThanOrEqual(lane.height);
  });

  it('LR 放不下（卡片会被挤到 <200px）时显式降级到 TB，不拿切碎的字换横向', () => {
    const six = {
      type: 'architecture' as const,
      title: '六层架构',
      layout: 'LR' as const,
      nodes: ['接入层', '网关层', '服务层', '缓存层', '存储层', '运维层'].map((label, i) => ({
        id: `n${i}`,
        label,
        group: label,
      })),
      edges: Array.from({ length: 5 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}`, label: `第 ${i + 1} 段` })),
    };
    const s = spec(six);
    expect(lrPlan(s, bandsOf(s), s.edges).fits).toBe(false);
    const figure = toHtml(s);
    expect(figure.html).toMatch(/class="fig tb( |")/);
    // 转版说明只在调试开关后面，默认图里一个字都不解释。
    expect(figure.html).not.toContain('已自动改为纵向');
    // 降级后仍然每条边都有箭头，没有关系串。
    expect(figure.html).not.toContain('关系：');
    expect(countOf(figure.html, 'class="bus')).toBe(s.edges.length);
    expect(figure.height).toBeLessThanOrEqual(FIGURE_HTML_MAX_HEIGHT);
  });
});

describe('图内不解释渲染决策：结构图默认一行页脚都不印', () => {
  it('所有结构图（含降级转 TB 的）默认页脚为空，连 .ftr 都不出', () => {
    for (const [name, input] of SPECS) {
      const html = toHtml(spec(input)).html;
      expect(html, name).not.toContain('个节点 ·');
      expect(html, name).not.toContain('条关系');
      expect(html, name).not.toContain('已自动改为纵向');
      expect(html, name).not.toContain('class="ftr"');
    }
  });

  it('真要调试时只有一个默认关闭的开关，打开才印（统计行 + 转版说明）', () => {
    // 与数据图同口径（`CHART_FOOTER_SUMMARY` = false）。
    expect(STRUCTURE_FOOTER_SUMMARY).toBe(false);
    const source = readFileSync(
      join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'figure-html.ts'),
      'utf8',
    );
    expect(source).toContain('export const STRUCTURE_FOOTER_SUMMARY = false');
    // 调试开关后面那句话还在（只是默认不印）。
    expect(source).toContain('function footerLines(');
    expect(source).toContain('if (!STRUCTURE_FOOTER_SUMMARY) return []');
    expect(source).toContain('已自动改为纵向');
  });

  it('LR 转 TB 的决策本身不受影响：安静地转，不在图上写字', () => {
    const four = spec({ ...ARCH, layout: 'LR' });
    // 4 个分层：4×200 + 3×56 = 968 > 577 → 卡片会被挤到 92px → 必须降级。
    expect(lrPlan(four, bandsOf(four), four.edges).fits).toBe(false);
    const html = toHtml(four).html;
    expect(html).toMatch(/class="fig tb( |")/);
    expect(html).not.toContain('class="fig lr"');
    expect(html).not.toContain('已自动改为纵向');
    expect(html).not.toContain('class="ftr"');
    // 每一条边仍然画成箭头（降级不改走线）。
    expect(countOf(html, 'class="bus') + countOf(html, 'class="peer"')).toBe(four.edges.length);
  });
});

describe('列高要把块间距算进去（少算就是裁切）', () => {
  it('LR 列高 = 标签块 + gap + 节点块（不是标签块直接接节点）', () => {
    const s = spec(LR2);
    const lr = lrPlan(s, bandsOf(s), s.edges);
    const column = lr.columns[0];
    expect(column.band.label, '这一列有分层标签').toBeTruthy();
    const cards =
      column.nodes.reduce((sum, item) => sum + item.height, 0) + (column.nodes.length - 1) * 10;
    // 标签块自己 + 它与节点块之间的一个 gap，都必须在列高里。
    expect(column.height).toBeGreaterThanOrEqual(cards + 10 + 8);
  });
});
