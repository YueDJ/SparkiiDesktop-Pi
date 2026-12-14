/**
 * 第 2 批：图高按类型设上限 + 图内最小字号 9.5pt（P2-5；旧值 9pt）。
 *
 * 钉住五件事：
 *  1. 档位：数据图 245 / 甘特 310 / 素材占位 261 / 结构图 375 / 认不出来源的图 512；
 *  2. 缩放永远等比（宽跟着缩、居中），绝不压扁；
 *  3. 天然尺寸在上限内 → 不缩、不放宽、不发 warning；
 *  4. 为保 9pt 按放宽阶梯一档一档往上让（`relaxedSteps`），让完仍超 → 512 硬上限；
 *  5. 图类型从哪来：`pending-*` 引用名 → 素材占位；`DiagramSpec.type` → 档位。
 */
import { describe, it, expect } from 'vitest';
import {
  FIGURE_CAP_BASIS_PX,
  FIGURE_HEIGHT_CAP_PX,
  FIGURE_MIN_FONT_PT,
  FIGURE_MIN_FONT_PX,
  figureKindOfRef,
  figureKindOfSpecType,
  figureRelaxLadder,
  figureScaleFloor,
  fitFigureSize,
} from '../shared/figure-size.js';
import { compileDocx, imageDisplaySize } from '../electron/main/security/docx-compile-service.js';
import { PLACEHOLDER_HEIGHT, PLACEHOLDER_WIDTH } from '../shared/figures/figure-placeholder.js';

/** 项目里真图的口径：出图目标 1803px 宽，按版心 577px 显示。 */
const DATA_CHART = { w: 1803, h: 1184 }; // 577 × 379
const GANTT = { w: 1803, h: 1678 }; // 577 × 537
const ARCH = { w: 1803, h: 1691 }; // 577 × 541
const FLOW = { w: 1803, h: 1416 }; // 577 × 453
const BODY_W = 577;

describe('档位（规范第 2 批的分档表）', () => {
  it('基准 816px；数据 245 / 甘特 310 / 占位 261 / 结构 375 / 未知 512', () => {
    expect(FIGURE_CAP_BASIS_PX).toBe(816);
    expect(FIGURE_HEIGHT_CAP_PX).toEqual({ data: 245, gantt: 310, pending: 261, structure: 375, unknown: 512 });
    // 第 3 批：占位图再矮一档（0.40 → 0.32 × 816 = 261）。
    expect(FIGURE_HEIGHT_CAP_PX.pending / FIGURE_CAP_BASIS_PX).toBeCloseTo(0.32, 2);
  });

  it('放宽阶梯从本档一路升到 512，且不越档', () => {
    expect(figureRelaxLadder('data')).toEqual([245, 261, 310, 375, 512]);
    expect(figureRelaxLadder('gantt')).toEqual([310, 375, 512]);
    expect(figureRelaxLadder('pending')).toEqual([261, 310, 375, 512]);
    expect(figureRelaxLadder('structure')).toEqual([375, 512]);
    expect(figureRelaxLadder('unknown')).toEqual([512]);
  });

  it('字号下限：梯底 12.67px ≈ 9.5pt，缩放下限正好是 1（天然尺寸已贴线，P2-5）', () => {
    expect(FIGURE_MIN_FONT_PX).toBeCloseTo(12.67, 2);
    expect(FIGURE_MIN_FONT_PX * 0.75).toBeCloseTo(FIGURE_MIN_FONT_PT, 2);
    expect(figureScaleFloor()).toBeCloseTo(1, 3);
    // 字号大的图有余量：16px 的字印 12pt，可缩到 9.5/12 ≈ 0.7917（P2-5 新底线）。
    expect(figureScaleFloor(16)).toBeCloseTo(9.5 / 12, 5);
  });

  it('类型来源：引用名认占位，spec.type 认四种档位', () => {
    expect(figureKindOfRef('figures/pending-企业营业执照-5ead14fb.png')).toBe('pending');
    expect(figureKindOfRef('figures/fig-arch.png')).toBe('unknown');
    expect(figureKindOfSpecType('chart-bar')).toBe('data');
    expect(figureKindOfSpecType('chart-radar')).toBe('data');
    expect(figureKindOfSpecType('gantt')).toBe('gantt');
    expect(figureKindOfSpecType('sequence')).toBe('structure');
    expect(figureKindOfSpecType('topology')).toBe('structure');
    expect(figureKindOfSpecType(undefined)).toBe('unknown');
    expect(figureKindOfSpecType('something-else')).toBe('unknown');
  });
});

describe('fitFigureSize：上限 / 等比 / 放宽', () => {
  it('素材占位按渲染尺寸出图：577 × 261 不再吃整页，也不缩', () => {
    const fit = fitFigureSize({
      kind: 'pending',
      dims: { w: PLACEHOLDER_WIDTH, h: PLACEHOLDER_HEIGHT },
      maxWidthPx: BODY_W,
    });
    expect(fit).toMatchObject({ width: 577, height: 261, scale: 1, relaxedSteps: 0 });
  });

  it('旧盘上的 379px 数据图（第 2 批遗留 PNG）：一路放宽到 512，不缩（要 warning）', () => {
    const fit = fitFigureSize({ kind: 'data', dims: DATA_CHART, maxWidthPx: BODY_W });
    // 第 3 批后模板自己把数据图画到 245px 内，这张 379 是**没重渲的旧图**：
    // 245/261/310/375 四档都要缩字，最后停在 512 那一档的天然尺寸（scale 1）。
    expect(fit.suggestedCapPx).toBe(245);
    expect(fit.capPx).toBe(512);
    expect(fit.height).toBe(379);
    expect(fit.scale).toBe(1);
    expect(fit.relaxedSteps).toBe(4);
    expect(fit.minFontPt).toBeCloseTo(9.5, 1);
  });

  it('字号有余量的数据图（设计字号 16px）真的会被缩到上限附近', () => {
    const fit = fitFigureSize({ kind: 'data', dims: DATA_CHART, maxWidthPx: BODY_W, minFontPx: 16 });
    // 245 档 → 0.646、261 档 → 0.688 都 < 底线 0.75；310 档 → 0.818 ≥ 0.75，收工。
    expect(fit.capPx).toBe(310);
    expect(fit.height).toBe(310);
    expect(fit.relaxedSteps).toBe(2);
    expect(fit.minFontPt).toBeGreaterThanOrEqual(FIGURE_MIN_FONT_PT - 0.05);
    // 等比：宽按同一倍率缩。
    expect(fit.width / fit.height).toBeCloseTo(1803 / 1184, 2);
  });

  it('结构图 541px：375 档会压到 6.2pt，放宽到 512 硬上限（只让 0.5pt，换一页不空）', () => {
    const fit = fitFigureSize({ kind: 'structure', dims: ARCH, maxWidthPx: BODY_W });
    expect(fit.suggestedCapPx).toBe(375);
    expect(fit.capPx).toBe(512);
    expect(fit.height).toBe(512);
    expect(fit.relaxedSteps).toBeGreaterThan(0); // 爬完了整条阶梯 (375 → 512)
    // 等比：宽高比与位图一致（没有压扁）。
    expect(fit.width / fit.height).toBeCloseTo(1803 / 1691, 2);
    // 如实报出落地字号：这一档达不到 9.5pt（约 8.99），所以调用方必须 warning。
    expect(fit.minFontPt).toBeCloseTo(8.99, 1);
    expect(fit.minFontPt).toBeLessThan(FIGURE_MIN_FONT_PT);
  });

  it('天然尺寸在上限内的图一点不动（不缩、不放宽、无 warning）', () => {
    // 扁的流程图（1803×900 → 577×288）本来就在结构图 375 档之内。
    const fit = fitFigureSize({ kind: 'structure', dims: { w: 1803, h: 900 }, maxWidthPx: BODY_W });
    expect(fit).toMatchObject({ width: 577, height: 288, scale: 1, relaxedSteps: 0, capPx: 375 });
  });

  it('453px 的流程图：375 档会压到 7.4pt，放宽到 512 且不缩（要 warning）', () => {
    const fit = fitFigureSize({ kind: 'structure', dims: FLOW, maxWidthPx: BODY_W });
    expect(fit).toMatchObject({ width: 577, height: 453, scale: 1, capPx: 512 });
    expect(fit.relaxedSteps).toBe(1);
    expect(fit.height).toBeGreaterThan(fit.suggestedCapPx);
  });

  it('竖长图：缩到 512 档兵底，宽也跟着缩、等比不压扁', () => {
    const fit = fitFigureSize({ kind: 'structure', dims: { w: 1000, h: 2000 }, maxWidthPx: BODY_W });
    // 天然是 577 × 1154（1.4 页）→ 512 档，宽同比缩到 256。
    expect(fit.height).toBe(512);
    expect(fit.width).toBe(Math.round((1000 * 512) / 2000));
    expect(fit.width / fit.height).toBeCloseTo(0.5, 2);
  });

  it('不认识的图（用户自己贴的 A4 扫描件）不按类型档位硬压', () => {
    const fit = fitFigureSize({ kind: 'unknown', dims: { w: 1803, h: 2550 }, maxWidthPx: BODY_W });
    expect(fit.suggestedCapPx).toBe(512);
    // unknown 只有 512 一档：天然 816 → 夹到 512（第 1 批行为不变）。
    expect(fit.height).toBe(512);
    expect(fit.relaxedSteps).toBe(1);
  });

  it('窄版心（招标文件把页边距改宽）时宽先按版心夹住', () => {
    const fit = fitFigureSize({ kind: 'data', dims: DATA_CHART, maxWidthPx: 400 });
    expect(fit.width).toBe(400);
    expect(fit.height).toBe(Math.round((1184 * 400) / 1803));
  });
});

describe('imageDisplaySize（几何基线不变）', () => {
  it('默认 512 上限的行为与第 1 批一致', () => {
    expect(imageDisplaySize({ w: 1803, h: 1573 })).toEqual({ width: 577, height: 503 });
    expect(imageDisplaySize({ w: 1803, h: 1691 })).toEqual({
      width: Math.round((1803 * 512) / 1691),
      height: 512,
    });
  });
});

describe('compileDocx 接线：类型决定显示高，并汇总一条体检', () => {
  /** 1×1 白点 PNG 不够看尺寸，这里直接拼一个 IHDR 头（编译只读 IHDR 宽高）。 */
  const pngOf = (w: number, h: number): Buffer => {
    const buffer = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
    buffer.writeUInt32BE(13, 8);
    buffer.write('IHDR', 12, 'ascii');
    buffer.writeUInt32BE(w, 16);
    buffer.writeUInt32BE(h, 20);
    return buffer;
  };

  const markdown = ['![总体架构](figures/fig-arch.png)', '', '![设备数量](figures/fig-dev.png)'].join('\n');

  it('每张图按自己的档位出图，超出建议高度只记一条汇总 warning', async () => {
    const result = await compileDocx(
      [{ title: '技术方案', markdown }],
      [
        { ref: 'figures/fig-arch.png', data: pngOf(1803, 1691), kind: 'structure' },
        { ref: 'figures/fig-dev.png', data: pngOf(1803, 1184), kind: 'data' },
      ],
      '智慧园区投标文件',
    );
    expect(result.ok).toBe(true);
    const summary = result.warnings.filter((w) => w.includes('超出建议高度'));
    expect(summary).toHaveLength(1);
    expect(summary[0]).toContain('图 1-1');
    expect(summary[0]).toContain('9.5pt');
  });

  it('不带 kind 的图按引用名兜底（unknown）→ 夹到 512 并发一条汇总 warning', async () => {
    const result = await compileDocx(
      [{ title: '技术方案', markdown: '![总体架构](figures/fig-arch.png)' }],
      [{ ref: 'figures/fig-arch.png', data: pngOf(1803, 1691) }],
      '智慧园区投标文件',
    );
    expect(result.ok).toBe(true);
    expect(result.warnings.filter((w) => w.includes('超出建议高度'))).toHaveLength(1);
  });
});
