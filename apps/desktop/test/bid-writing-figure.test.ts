import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { normalizeSpec, toSvg, toDrawioXml, layout, EXPORT_PALETTE } from '../agents/bid-writing/surface/figure-converter.js';
import {
  FIGURE_TARGET_WIDTH_PX,
  figurePrintScale,
  figureRenderTarget,
} from '../shared/figure-print.js';
import {
  createRenderDiagramService,
  embedSourceXml,
  svgDimensions,
  type OffscreenRenderer,
} from '../electron/main/security/render-diagram-service.js';
import { planTiles, tilePlacement } from '../electron/main/security/render-tiles.js';

const spec = normalizeSpec({
  type: 'architecture',
  title: '系统总体架构',
  layout: 'TB',
  nodes: [
    { id: 'app', label: '应用层', group: '应用层', items: ['运维门户', '移动应用'] },
    { id: 'plat', label: '平台层', group: '平台层', items: ['数据汇聚', '服务网关'] },
  ],
  edges: [{ from: 'plat', to: 'app', label: '提供服务' }],
});

describe('figure-converter (product §7)', () => {
  it('normalizes a valid spec and rejects invalid', () => {
    expect(spec).not.toBeNull();
    expect(normalizeSpec({ nodes: [] })).toBeNull();
    expect(normalizeSpec(null)).toBeNull();
  });

  it('drops edges referencing unknown nodes', () => {
    const s = normalizeSpec({ nodes: [{ id: 'a', label: 'A' }], edges: [{ from: 'a', to: 'ghost' }] })!;
    expect(s.edges.length).toBe(0);
  });

  it('lays out deterministic positions', () => {
    const a = layout(spec!);
    const b = layout(spec!);
    expect(a).toEqual(b);
    expect(a.length).toBe(2);
  });

  it('renders SVG with Chinese labels and no pixel coordinates from model', () => {
    const svg = toSvg(spec!);
    expect(svg).toContain('系统总体架构');
    expect(svg).toContain('应用层');
    expect(svg).toContain('提供服务');
    expect(svg).toContain('<line');
    expect(svg.startsWith('<svg')).toBe(true);
  });

  it('emits editable draw.io XML with nodes and edges', () => {
    const xml = toDrawioXml(spec!);
    expect(xml).toContain('<mxfile');
    expect(xml).toContain('应用层');
    expect(xml).toContain('edge="1"');
    expect(xml).toContain('</mxfile>');
  });

  it('keeps export assets on the fixed light palette, never on theme tokens', () => {
    // 导出物要被打印/贴进 Word/发给客户，深色主题不能把它们染黑。
    expect(EXPORT_PALETTE.background).toBe('#FFFFFF');
    expect(EXPORT_PALETTE.text).toBe('#1E293B');
    expect(EXPORT_PALETTE.textSecondary).toBe('#475569');
    expect(toSvg(spec!)).toContain('fill="#FFFFFF"');
    expect(toSvg(spec!)).toContain('fill="#475569"');
    expect(toDrawioXml(spec!)).toContain('fillColor=#EFF6FF;strokeColor=#2563EB;');
  });
});

describe('P7 render service', () => {
  it('parses SVG dimensions', () => {
    expect(svgDimensions('<svg width="720" height="360" viewBox="0 0 720 360"></svg>')).toEqual({ width: 720, height: 360 });
    expect(svgDimensions('<svg viewBox="0 0 400 250"></svg>')).toEqual({ width: 400, height: 250 });
  });

  it('embeds draw.io source XML in PNG tEXt and round-trips it', () => {
    // Minimal PNG prefix: signature(8) + IHDR length(4) + IHDR type(4) + IHDR data(13) + IHDR crc(4) = 33 bytes.
    const png = Buffer.alloc(33);
    png.set(Buffer.from('89504e470d0a1a0a', 'hex'), 0);
    png.set(Buffer.from('IHDR', 'ascii'), 12);
    const source = '<mxfile><diagram>x</diagram></mxfile>';
    const embedded = embedSourceXml(png, source);
    // Chunk starts right after 33-byte prefix: [len:4][type:4][keyword+NUL][value][crc:4]
    const len = embedded.readUInt32BE(33);
    expect(embedded.subarray(37, 41).toString('ascii')).toBe('tEXt');
    const payloadStart = 41 + 'mxfile'.length + 1;
    const payload = embedded.subarray(payloadStart, payloadStart + len - 'mxfile'.length - 1).toString('ascii');
    const decoded = inflateSync(Buffer.from(payload, 'base64url')).toString('utf8');
    expect(decoded).toBe(source);
  });

  it('asks for the print target, not for an accidental 2x', () => {
    // 口径：版心 577px @96dpi × 300dpi → 1803px 宽；640×550 的图正好 scale ≈ 2.817。
    expect(FIGURE_TARGET_WIDTH_PX).toBe(1803);
    expect(figurePrintScale(640)).toBeCloseTo(2.8171875, 5);
    expect(figurePrintScale(1803)).toBe(1);
    // 源图比目标宽时按 <1 缩小到 1803：超过 300ppi 的像素打印时会被丢掉，
    // 留着只会让目标框超出屏幕（宽图根本出不来）。
    expect(figurePrintScale(2040)).toBeCloseTo(1803 / 2040, 6);
    expect(figurePrintScale(4096)).toBeCloseTo(1803 / 4096, 6);

    const target = figureRenderTarget(toSvg(spec!));
    const boxWidth = Math.round(target.width * target.scale);
    expect(target.width).toBeGreaterThan(0);
    expect(boxWidth).toBe(FIGURE_TARGET_WIDTH_PX);
    // 宽图（2040）也一样：目标框还是 1803，不会长出屏幕去。
    const wide = figureRenderTarget('<svg width="2040" height="360"></svg>');
    expect(wide.scale).toBeCloseTo(1803 / 2040, 6);
    expect(Math.round(wide.width * wide.scale)).toBe(1803);
    expect(Math.round(wide.height * wide.scale)).toBe(Math.round((360 * 1803) / 2040));
    // 比例不变：高宽比与原 SVG 一致
    const svg = toSvg(spec!);
    const sourceWidth = Number(/width="(\d+)/.exec(svg)![1]);
    const sourceHeight = Number(/height="(\d+)/.exec(svg)![1]);
    expect(Math.abs(Math.round(target.height * target.scale) - Math.round(sourceHeight * (boxWidth / sourceWidth)))).toBeLessThanOrEqual(1);
  });

  it('bid surface hands no layout box at all any more: the pipeline owns scale (P3)', () => {
    // P3 之前这两处直连 `renderDiagram`，目标框（586 → 1831）由面板自己算；
    // 现在面板只写 .json/.drawio 源，出图（含 300ppi 目标宽）全在管线里，
    // 所以面板不该再出现渲染调用，也不该再算布局盒。
    const surface = readFileSync(
      join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'index.tsx'),
      'utf8',
    );
    expect(surface).not.toMatch(/\brenderDiagram\(/);
    expect(surface).not.toMatch(/htmlRenderTarget\(/);
    // 目标宽/缩放的唯一口径仍在 figure-html（管线调它），没有被搬进面板。
    const figureHtml = readFileSync(
      join(__dirname, '..', 'shared', 'figures', 'figure-html.ts'),
      'utf8',
    );
    expect(figureHtml).toContain('export function htmlRenderTarget');
  });

  it('renders via injected renderer and fails closed on empty svg', async () => {
    let called = 0;
    let box = { width: 0, height: 0 };
    const fake: OffscreenRenderer = {
      async renderHtml(html, width, height, scale) {
        called++;
        expect(html).toContain('<svg width="640" height="550">');
        box = { width: Math.round(width * scale), height: Math.round(height * scale) };
        return Buffer.from('PNGDATA');
      },
    };
    const svc = createRenderDiagramService(fake);
    // No width/height/scale from the caller (the shape that used to fall back to 2x).
    const ok = await svc.render({ svg: '<svg width="640" height="550"></svg>' });
    expect(ok.ok).toBe(true);
    expect(ok.png?.toString()).toBe('PNGDATA');
    expect(called).toBe(1);
    expect(box.width).toBeGreaterThanOrEqual(1803);
    expect(box.height).toBeGreaterThanOrEqual(1549);

    // An explicit request still wins (the bid surface sends exactly this).
    const explicit = await svc.render({ svg: '<svg width="640" height="550"></svg>', width: 640, height: 550, scale: 1 });
    expect(explicit.ok).toBe(true);
    expect(box).toEqual({ width: 640, height: 550 });

    const bad = await svc.render({ svg: '   ' });
    expect(bad.ok).toBe(false);
  });
});

describe('宽/高超出窗口时的分片计划 (render-tiles)', () => {
  /** 某一点是否被至少一片拍到（按 plan 的滚动落点与片宽/片高算）。 */
  const covers = (plan: ReturnType<typeof planTiles>, px: number, py: number): boolean =>
    plan.tiles.some((tile) =>
      px >= tile.scrollX && px < Math.min(tile.scrollX + tile.width, plan.boxWidth) &&
      py >= tile.scrollY && py < Math.min(tile.scrollY + tile.height, plan.boxHeight));

  const view = { width: 1920, height: 1032 }; // 本机 offscreen 窗口的实际天花板

  it('横向：2040×360 的目标在 1920 宽的窗口里拍 2 列，拼回一张不漏', () => {
    const plan = planTiles({ boxWidth: 2040, boxHeight: 360, tileWidth: view.width, tileHeight: view.height });
    expect(plan.tiles).toHaveLength(2);
    expect(plan.tiles.map((t) => [t.scrollX, t.scrollY])).toEqual([[0, 0], [120, 0]]);
    for (const px of [0, 1, 959, 1919, 1920, 2039]) expect(covers(plan, px, 0)).toBe(true);
    expect(covers(plan, 2040, 0)).toBe(false); // 出界的点当然不算
  });

  it('纵向不变：1831×3980 仍是 1 列 × 4 行', () => {
    const plan = planTiles({ boxWidth: 1831, boxHeight: 3980, tileWidth: view.width, tileHeight: view.height });
    expect(plan.tiles.map((t) => t.scrollY)).toEqual([0, 1032, 2064, 2948]);
    for (const py of [0, 1031, 1032, 3979]) expect(covers(plan, 0, py)).toBe(true);
  });

  it('两轴都超：2600×2400 走 2×3 网格，四角都被覆盖', () => {
    const plan = planTiles({ boxWidth: 2600, boxHeight: 2400, tileWidth: view.width, tileHeight: view.height });
    expect(plan.tiles).toHaveLength(6);
    for (const [px, py] of [[0, 0], [2599, 0], [0, 2399], [2599, 2399], [1919, 1031], [1920, 1032]]) {
      expect(covers(plan, px, py)).toBe(true);
    }
  });

  it('落点被夹住时按实际落点算尺寸，拼图仍是精确的 box', () => {
    const plan = planTiles({ boxWidth: 2600, boxHeight: 2400, tileWidth: view.width, tileHeight: view.height });
    // 页面滚不到 2600-1920 以后：回读到的落点被滚动极限夹住，尺寸不变。
    expect(tilePlacement(plan, { x: 5000, y: 5000 })).toEqual({ x: 680, y: 1368, width: 1920, height: 1032 });
    // 正常落点原样保留（不自己造偏移）。
    expect(tilePlacement(plan, { x: 600, y: 1300 })).toEqual({ x: 600, y: 1300, width: 1920, height: 1032 });
    // 比一屏小的目标：一片拍完，尺寸就是目标本身。
    const single = planTiles({ boxWidth: 800, boxHeight: 600, tileWidth: view.width, tileHeight: view.height });
    expect(tilePlacement(single, { x: 0, y: 0 })).toEqual({ x: 0, y: 0, width: 800, height: 600 });
  });
});
