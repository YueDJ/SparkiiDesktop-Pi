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
    // 口径：版心 586px @96dpi × 300dpi → 1831px 宽；640×550 的图正好 scale ≈ 2.861。
    expect(FIGURE_TARGET_WIDTH_PX).toBe(1831);
    expect(figurePrintScale(640)).toBeCloseTo(2.861, 3);
    expect(figurePrintScale(1831)).toBe(1);
    expect(figurePrintScale(4096)).toBe(1); // 已经比目标宽，不缩小

    const target = figureRenderTarget(toSvg(spec!));
    const boxWidth = Math.round(target.width * target.scale);
    expect(target.width).toBeGreaterThan(0);
    expect(boxWidth).toBe(FIGURE_TARGET_WIDTH_PX);
    // 比例不变：高宽比与原 SVG 一致
    const svg = toSvg(spec!);
    const sourceWidth = Number(/width="(\d+)/.exec(svg)![1]);
    const sourceHeight = Number(/height="(\d+)/.exec(svg)![1]);
    expect(Math.abs(Math.round(target.height * target.scale) - Math.round(sourceHeight * (boxWidth / sourceWidth)))).toBeLessThanOrEqual(1);
  });

  it('both bid-surface call sites hand that target to renderDiagram', () => {
    // 两处调用之前只传了 svg，服务只能按原像素出图（A4 上 99-210 ppi）。
    const surface = readFileSync(
      join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'index.tsx'),
      'utf8',
    );
    const calls = [...surface.matchAll(/renderDiagram\(\{/g)].map((m) => surface.slice(m.index!, m.index! + 420));
    expect(calls.length).toBe(2);
    for (const call of calls) expect(call).toContain('...figureRenderTarget(svg)');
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
    expect(box.width).toBeGreaterThanOrEqual(1831);
    expect(box.height).toBeGreaterThanOrEqual(1574);

    // An explicit request still wins (the bid surface sends exactly this).
    const explicit = await svc.render({ svg: '<svg width="640" height="550"></svg>', width: 640, height: 550, scale: 1 });
    expect(explicit.ok).toBe(true);
    expect(box).toEqual({ width: 640, height: 550 });

    const bad = await svc.render({ svg: '   ' });
    expect(bad.ok).toBe(false);
  });
});
