/**
 * 图表质量的**几何闸门**：用 `silver-pebble-3mf` 项目落盘的 7 份真实图源（逐字复制到
 * `test/fixtures/figure-quality/`，不许另造“漂亮样例”），在离屏 Chromium 里按版心宽
 * （577 逻辑 px）真排版，量四件事：
 *
 *  1. 图内最小字号 ≥ 9pt（按 `shared/figure-size.ts` 的 300ppi 口径换算打印尺寸）；
 *  2. 任意两段可见文字的 client rect 不相交（容差 0.5px）；
 *  3. 内容包围盒占画布 ≥ 70%（宽、高各自算：内容不许缩在角落、大片留白）；
 *  4. 甘特图必须有时间轴元素且 ≥ 3 个刻度标签；
 *  5. 连线标签数 == spec 里显式 `label` 的条数（多一条（例如拿节点名顶替）就是红）。
 *
 * 为什么必须真渲染：字号、折行、重叠、占比全是浏览器排版的结果。用“我们自己算的高度”
 * 去断言只是自证——估高差一行就会裁字或压字，而估高本身仍然自洽。
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeSpec, type DiagramSpec } from '../agents/bid-writing/surface/figure-converter.js';
import { FIGURE_HTML_WIDTH, toHtml } from '../agents/bid-writing/surface/figure-html.js';
import { fitFigureSize, type FigureKind } from '../shared/figure-size.js';
import { closeBrowser, measure, sharedBrowser, summaryOf, type Measurement } from './support/figure-geometry.js';

const FIXTURE_DIR = join(__dirname, 'fixtures', 'figure-quality');

/** 验收夹具：7 份真实图源（`silver-pebble-3mf/output/figures/*.json`）。 */
const FIXTURES = [
  'emergency-flow',
  'impl-org',
  'impl-schedule',
  'install-flow',
  'iot-platform',
  'ops-workflow',
  'water-process',
] as const;

/** 内容包围盒占比的下限（宽、高各自算）。 */
const MIN_FILL = 0.7;
/** 图内最小字号（pt，小五）：视觉规范第 2 批的红线。 */
const MIN_FONT_PT = 9;
/** pt 比较的容差（px→pt 取整误差）。 */
const FONT_EPSILON_PT = 0.05;
/** 甘特图至少要有几个刻度标签才叫“有时间轴”。 */
const MIN_GANTT_TICKS = 3;

/**
 * 正文里图片位的显示宽（逻辑 px）：业主口径的“586px 显示宽”。
 *
 * 版心宽是 577，但屏幕上图片位会拉到 586（≈1831/300ppi×96）：图是位图，显示宽只改变整体
 * 缩放，所以那里的打印字号 = 设计字号 × 586/577——比版心宽的情况更宽裕，也要能断言。
 */
const DISPLAY_WIDTH_PX = 586;

interface Row {
  name: string;
  type: string;
  canvas: { w: number; h: number };
  minFontPx: number;
  minFontText: string;
  printScale: number;
  minFontPt: number;
  overlaps: number;
  worstOverlap: { depth: number; a: string; b: string; area: number } | null;
  fillWidth: number;
  fillHeight: number;
  margins: { top: number; right: number; bottom: number; left: number };
  scrollHeight: number;
  edgeLabels: string[];
  expectEdgeLabels: number;
  ganttTicks: string[];
}

const rows: Row[] = [];
let browserReady: Promise<void> | null = null;

const specOf = (name: string): DiagramSpec => {
  const parsed = normalizeSpec(JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8')));
  if (!parsed) throw new Error(`${name}.json 无法被 normalizeSpec 识别`);
  return parsed;
};

const kindOf = (spec: DiagramSpec): FigureKind => (spec.type === 'gantt' ? 'gantt' : 'structure');

/** 打印倍率：与 docx 编译时同一函数（`fitFigureSize`），不在这里另写一套换算。 */
function printScaleOf(spec: DiagramSpec, width: number, height: number): number {
  const fit = fitFigureSize({
    kind: kindOf(spec),
    // PNG 像素尺寸 = 逻辑尺寸 × (1803 / 577)；`fitFigureSize` 内部按宽缩回 577。
    dims: { w: Math.round(width * (1803 / 577)), h: Math.round(height * (1803 / 577)) },
    maxWidthPx: 577,
  });
  return fit.scale;
}

async function measureFixture(name: string): Promise<{ spec: DiagramSpec; measurement: Measurement; row: Row }> {
  if (!browserReady) browserReady = sharedBrowser().then(() => undefined);
  await browserReady;
  const browser = await sharedBrowser();
  const spec = specOf(name);
  const figure = toHtml(spec);
  const shots = process.env.FIGURE_QUALITY_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  const measurement = await measure(browser, figure.html, FIGURE_HTML_WIDTH, {
    canvasHeight: figure.height,
    ...(shots ? { screenshot: join(shots, `${name}.png`), deviceScaleFactor: 2 } : {}),
  });
  const scale = printScaleOf(spec, figure.width, figure.height);
  const worst = measurement.overlaps[0];
  const expectEdgeLabels = spec.edges.filter((edge) => (edge.label ?? '').trim()).length;
  const row: Row = {
    name,
    type: spec.type,
    canvas: { w: measurement.width, h: measurement.height },
    minFontPx: measurement.minFontPx,
    minFontText: measurement.minFontText?.text ?? '',
    printScale: Number(scale.toFixed(4)),
    minFontPt: Number((measurement.minFontPx * 0.75 * scale).toFixed(2)),
    overlaps: measurement.overlaps.length,
    worstOverlap: worst
      ? { depth: Number(worst.depth.toFixed(1)), a: worst.a.text, b: worst.b.text, area: Math.round(worst.area) }
      : null,
    fillWidth: Number((measurement.fill.width * 100).toFixed(1)),
    fillHeight: Number((measurement.fill.height * 100).toFixed(1)),
    margins: {
      top: Number(measurement.margins.top.toFixed(1)),
      right: Number(measurement.margins.right.toFixed(1)),
      bottom: Number(measurement.margins.bottom.toFixed(1)),
      left: Number(measurement.margins.left.toFixed(1)),
    },
    scrollHeight: measurement.scrollHeight,
    edgeLabels: measurement.edgeLabels.map((text) => text.text),
    expectEdgeLabels,
    ganttTicks: measurement.ganttTicks,
  };
  rows.push(row);
  console.log(summaryOf(name, measurement, scale));
  return { spec, measurement, row };
}

afterAll(async () => {
  const report = process.env.FIGURE_QUALITY_REPORT;
  if (report) {
    mkdirSync(join(report, '..'), { recursive: true });
    writeFileSync(report, `${JSON.stringify(rows, null, 2)}\n`);
    const lines = rows.map(
      (row) =>
        `| ${row.name} | ${row.minFontPx}px / ${row.minFontPt}pt | ${row.overlaps}${row.worstOverlap ? ` (${row.worstOverlap.depth}px「${row.worstOverlap.a}」×「${row.worstOverlap.b}」)` : ''} | ${row.fillWidth}% / ${row.fillHeight}% | ${row.edgeLabels.length} / ${row.expectEdgeLabels} | ${row.ganttTicks.length} | ${row.canvas.w}×${row.canvas.h} |`,
    );
    writeFileSync(`${report}.md`, `| 图 | 最小字号 | 重叠对 | 包围盒占比(宽/高) | 连线标签(实/应) | 刻度数 | 画布 |\n| --- | --- | --- | --- | --- | --- | --- |\n${lines.join('\n')}\n`);
  }
  await closeBrowser();
});

describe('7 张真图：字号 / 重叠 / 铺满 / 时间轴 / 连线标签', () => {
  for (const name of FIXTURES) {
    it(`${name}：几何闸门`, async () => {
      const { spec, measurement, row } = await measureFixture(name);

      // 1) 最小字号：图内最小字 × 打印倍率 ≥ 9pt。
      expect(row.minFontPt, `${name} 图内最小字 ${row.minFontPx}px 落在「${row.minFontText}」上，打印后只有 ${row.minFontPt}pt`)
        .toBeGreaterThanOrEqual(MIN_FONT_PT - FONT_EPSILON_PT);
      // 同一张图在正文图片位（586px 显示宽）= 1831px @300ppi 也成立。
      expect(row.minFontPt * (DISPLAY_WIDTH_PX / 577), `${name} 在 586px 图片位上只有 ${(row.minFontPt * (DISPLAY_WIDTH_PX / 577)).toFixed(2)}pt`)
        .toBeGreaterThanOrEqual(MIN_FONT_PT - FONT_EPSILON_PT);

      // 2) 零文本重叠（容差 0.5px，见 figure-geometry.ts）。
      const worst = measurement.overlaps[0];
      expect(
        measurement.overlaps.length,
        `${name} 有 ${measurement.overlaps.length} 对文字重叠，最坏 ${worst ? `${worst.depth.toFixed(1)}px：「${worst.a.text}」×「${worst.b.text}」` : ''}`,
      ).toBe(0);

      // 3) 内容铺满：宽、高各自 ≥ 70%（不满足的那一维就是结论）。
      expect(row.fillWidth, `${name} 内容只占画布宽的 ${row.fillWidth}%（缩在左/右侧、大片横向留白）`).toBeGreaterThanOrEqual(
        MIN_FILL * 100,
      );
      expect(row.fillHeight, `${name} 内容只占画布高的 ${row.fillHeight}%（缩在顶部、大片竖向留白）`).toBeGreaterThanOrEqual(
        MIN_FILL * 100,
      );
      // 内容不许溢出布局盒（溢出=PNG 会把它裁掉）。
      expect(measurement.scrollHeight, `${name} 内容 ${measurement.scrollHeight}px 高过布局盒 ${measurement.height}px，出图会被裁`)
        .toBeLessThanOrEqual(measurement.height + 1);

      // 4) 甘特图必须有时间轴 + 刻度标签。
      if (spec.type === 'gantt') {
        expect(measurement.ganttTicks.length, `${name} 没有刻度标签（时间轴不可读）`).toBeGreaterThanOrEqual(MIN_GANTT_TICKS);
        expect(measurement.ganttTicks.join(' ')).not.toBe('');
      }

      // 5) 连线标签：只许有 spec 显式给的 label，一条不多、一条不少。
      expect(row.edgeLabels.length, `${name} 连线标签 ${row.edgeLabels.length} 条，spec 里只有 ${row.expectEdgeLabels} 条（多余 = 拿节点标题顶替了）`)
        .toBe(row.expectEdgeLabels);
    }, 120_000);
  }
});
