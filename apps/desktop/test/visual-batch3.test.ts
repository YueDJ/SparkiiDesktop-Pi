/**
 * 视觉规范第 3 批：**图真的变扁**、目录三份清单并到一页。
 *
 * 钉住四件事：
 *  1. 数据图（bar/line）的天然高度已经落在 245px 上限内 —— 不再靠缩放挤进去
 *     （缩放就会把 12px=9pt 的刻度字缩到 8pt 以下）；
 *  2. 结构图的第三档（TIGHT：只压间距、不压字）能让 4 层图落进 375px；
 *  3. 甘特图行高按上限倒算（不是写死 24px），但受 16px 行高硬底限制；
 *  4. 图目录 / 表目录紧跟标题目录，**不再另起一页**（没有标题目录时才另起）。
 */
import { describe, it, expect } from 'vitest';
import { toHtml } from '../shared/figures/figure-html.js';
import { normalizeSpec } from '../shared/figures/figure-converter.js';
import { FIGURE_HEIGHT_CAP_PX } from '../shared/figure-size.js';
import { compileDocx } from '../electron/main/security/docx-compile-service.js';
import { zipText } from './zip-entry.js';

const spec = (raw: Record<string, unknown>) => normalizeSpec(raw as never)!;

/** 真机形状的柱状图：2 个系列、6 个长中文类目（会把类目名折成两行）。 */
const barSpec = () =>
  spec({
    type: 'chart-bar',
    title: '主要设备配置数量',
    unit: '台（个/套）',
    source: 'input/requirements.json 第 3 条',
    categories: ['二氧化碳传感器', '温湿度传感器', '智能电表', '水表', '电梯监测', 'LED 大屏'],
    series: [
      { name: '数量', values: [38, 264, 419, 66, 25, 6] },
      { name: '其中已到货', values: [12, 90, 200, 20, 8, 2] },
    ],
  });

describe('数据图：天然高度就在 245px 上限内（不靠缩图）', () => {
  it('柱状图整图 ≤ 245px，且图内字号就是设计字号（scale = 1）', () => {
    const figure = toHtml(barSpec());
    expect(figure.width).toBe(577);
    expect(figure.height).toBeLessThanOrEqual(FIGURE_HEIGHT_CAP_PX.data);
    // 第 2 批的天然尺寸是 379px（上限 245 → 只能缩到 0.65 → 字掉到 5.8pt）。
    expect(figure.height).toBeLessThan(379);
    // 绘图区还在（不是把图压成一条线）：至少 84px。
    expect(figure.height).toBeGreaterThan(200);
  });

  it('类目少、只有一行的折线图同样不超上限', () => {
    const figure = toHtml(
      spec({
        type: 'chart-line',
        title: '并网可用率',
        unit: '%',
        source: '运维月报',
        categories: ['1月', '2月', '3月', '4月', '5月', '6月'],
        series: [{ name: '可用率', values: [99.5, 99.6, 99.4, 99.7, 99.8, 99.9] }],
      }),
    );
    expect(figure.height).toBeLessThanOrEqual(FIGURE_HEIGHT_CAP_PX.data);
  });
});

describe('结构图：TIGHT 档只压间距不压字', () => {
  it('5 层 + 2 个側边体系的架构图落在 375px 内（第 2 批同形状是 508px）', () => {
    const labels = ['展示层', '应用层', '孪生基座层', '数据层', '接入层'];
    const figure = toHtml(
      spec({
        type: 'architecture',
        title: '系统总体架构',
        layout: 'TB',
        nodes: [
          ...labels.map((label, i) => ({ id: `n${i}`, label, group: label })),
          { id: 'std', label: '标准规范体系', group: '两大体系' },
          { id: 'sec', label: '安全保障体系', group: '两大体系' },
        ],
        edges: labels.slice(1).map((_, i) => ({ from: `n${i}`, to: `n${i + 1}`, label: '调用' })),
      }),
    );
    expect(figure.height).toBeLessThanOrEqual(FIGURE_HEIGHT_CAP_PX.structure);
    // 是“压间距”而不是“换版式”：分辨率仍是版心宽。
    expect(figure.width).toBe(577);
  });
});

describe('甘特图：行高按上限倒算', () => {
  it('13 个任务 6 个分组：行高被压到 16px 硬底（不再写死 24）', () => {
    const tasks = Array.from({ length: 13 }, (_, i) => ({
      name: `任务${i + 1}`,
      group: `阶段${Math.floor(i / 2.2) + 1}`,
      start: i * 7,
      days: 10,
    }));
    const figure = toHtml(spec({ type: 'gantt', title: '实施进度计划', unit: 'week', tasks }));
    // 行高 24 → 16 之后总高从 537 降到 ~370；上限 310 受「13 行 × 16px + 6 个分组带」限制。
    expect(figure.height).toBeLessThan(537);
    expect(figure.height).toBeGreaterThan(FIGURE_HEIGHT_CAP_PX.gantt);
  });
});

describe('目录：标题目录 + 图目录 + 表目录同页', () => {
  const pngOf = (w: number, h: number): Buffer => {
    const buffer = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
    buffer.writeUInt32BE(13, 8);
    buffer.write('IHDR', 12, 'ascii');
    buffer.writeUInt32BE(w, 16);
    buffer.writeUInt32BE(h, 20);
    return buffer;
  };
  const markdown = [
    '# 技术方案',
    '',
    '## 系统架构',
    '',
    '![系统总体架构](figures/fig-arch.png)',
    '',
    '## 设备清单',
    '',
    '| 序号 | 设备名称 | 数量 |',
    '| --- | --- | --- |',
    '| 1 | 智能电表 | 419 |',
  ].join('\n');

  const paragraphs = (xml: string): string[] => [...xml.matchAll(/<w:p>[\s\S]*?<\/w:p>/g)].map((m) => m[0]);
  const textOf = (p: string): string => [...p.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join('');

  it('图目录 / 表目录的段落没有 pageBreakBefore（紧跟标题目录）', async () => {
    const result = await compileDocx(
      [{ title: '投标文件', markdown }],
      [{ ref: 'figures/fig-arch.png', data: pngOf(1803, 1087), kind: 'structure' }],
      '智慧园区投标文件',
    );
    expect(result.ok).toBe(true);
    const xml = zipText(result.docx!, 'word/document.xml');
    const list = (title: string) => paragraphs(xml).find((p) => textOf(p) === title);
    // P1-11：标题目录在单独一节（section break nextPage），不再靠段落 pageBreakBefore。
    expect(list('目录')).toBeTruthy();
    expect(list('目录')!).not.toContain('pageBreakBefore');
    expect(xml).toContain('<w:type w:val="nextPage"/>');
    for (const title of ['图目录', '表目录']) {
      const paragraph = list(title);
      expect(paragraph, title).toBeTruthy();
      expect(paragraph!, title).not.toContain('pageBreakBefore');
      // 小标题不许和清单被页界拆开。
      expect(paragraph!, title).toContain('keepNext');
    }
  });
});
