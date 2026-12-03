/**
 * 老项目图表批量重渲 — 规则层面（不是渲染质量）的守卫。
 *
 * 这里锁的是三条硬要求：人工替换的 PNG 一个字节都不许动、没有 `.json` 的图不猜着画、
 * 批量动作不碰正文 `.md`；外加"失败必须进清单，不能静默"和幂等（重跑不产生新结果）。
 * 真机 300ppi 的实测数字见交付报告，不在单测里造像素。
 */
import { describe, it, expect } from 'vitest';
import { Buffer } from 'node:buffer';
import { embedSourceXml } from '../electron/main/security/render-diagram-service.js';
import { normalizeSpec } from '../agents/bid-writing/surface/figure-converter.js';
import { htmlRenderTarget, toHtml } from '../agents/bid-writing/surface/figure-html.js';
import {
  describeFigureBatch,
  figureNamesOf,
  hasEmbeddedSource,
  pngWidth,
  renderTargetPath,
  rerenderProjectFigures,
  summarizeFigureBatch,
  type FigureBatchApi,
  type FigureBatchResult,
} from '../agents/bid-writing/surface/figure-batch.js';

const SPEC = {
  type: 'architecture',
  title: '系统总体架构',
  layout: 'TB',
  nodes: [
    { id: 'app', label: '应用层' },
    { id: 'plat', label: '平台层' },
  ],
  edges: [{ from: 'plat', to: 'app', label: '提供服务' }],
};

const TARGET = htmlRenderTarget(toHtml(normalizeSpec(SPEC)!));
const TARGET_WIDTH = Math.round(TARGET.width * TARGET.scale);

const MXFILE = '<mxfile><diagram>x</diagram></mxfile>';

/** 造一张最小但结构合法的 PNG：IHDR 里带真实像素宽高。 */
function png(width: number, height = 550, source?: string): Uint8Array {
  const base = Buffer.alloc(33);
  base.set(Buffer.from('89504e470d0a1a0a', 'hex'), 0);
  base.writeUInt32BE(13, 8);
  base.set(Buffer.from('IHDR', 'ascii'), 12);
  base.writeUInt32BE(width, 16);
  base.writeUInt32BE(height, 20);
  // IHDR data 余下 5 字节：bitDepth=8, colorType=6, compression/filter/interlace=0
  base.set([8, 6, 0, 0, 0], 24);
  return new Uint8Array(source ? embedSourceXml(base, source) : base);
}

interface FakeFs {
  files: Record<string, Uint8Array | string>;
}

interface RenderCall {
  path: string;
  width?: number;
  height?: number;
  scale?: number;
  sourceXml?: string;
}

/**
 * 注入式假 IPC：只实现批量动作真正会用到的那四个方法。
 * `renderedWidth` 可以让渲染"不按 scale 放大"（复现 a40fba5 之前静默出 1x 的 bug）。
 */
function makeApi(
  fs: FakeFs,
  options: { failRender?: string; renderedWidth?: number; readBackWidth?: number } = {},
) {
  const renderCalls: RenderCall[] = [];
  const writes: string[] = [];
  const api: FigureBatchApi = {
    workspaceList: async ({ path }) => {
      if (!path.startsWith('output/figures')) return { ok: true, op: 'list', path, entries: [] };
      const entries = Object.keys(fs.files)
        .filter((file) => file.startsWith(`${path}/`))
        .map((file) => file.slice(path.length + 1));
      return { ok: true, op: 'list', path, entries };
    },
    workspaceRead: async ({ path }) => {
      const value = fs.files[path];
      return typeof value === 'string'
        ? { ok: true, op: 'read', path, content: value }
        : { ok: false as const, code: 'IO_FAILED' as const, reason: `没有 ${path}` };
    },
    workspaceReadBytes: async ({ path }) => {
      const value = fs.files[path];
      if (value instanceof Uint8Array) {
        return { ok: true, op: 'readBytes', path, bytesBase64: Buffer.from(value).toString('base64') };
      }
      return { ok: false as const, code: 'IO_FAILED' as const, reason: `没有 ${path}` };
    },
    renderDiagram: async (req) => {
      renderCalls.push({
        path: req.path,
        width: req.width,
        height: req.height,
        scale: req.scale,
        sourceXml: req.sourceXml,
      });
      if (options.failRender) {
        return { ok: false as const, code: 'IO_FAILED' as const, reason: options.failRender };
      }
      const width = options.renderedWidth ?? Math.round((req.width ?? 1) * (req.scale ?? 1));
      const height = Math.round((req.height ?? 1) * (req.scale ?? 1));
      const back = options.readBackWidth ?? width;
      fs.files[req.path] = png(back, height, req.sourceXml);
      writes.push(req.path);
      return { ok: true, op: 'renderDiagram', path: req.path };
    },
  };
  return { api, renderCalls, writes };
}

describe('figure-batch — 哪些图进批量', () => {
  it('一次生成的三件同名文件只算一张图', () => {
    expect(figureNamesOf(['fig-1.json', 'fig-1.drawio', 'fig-1.png', 'fig-2.png', 'notes.txt']))
      .toEqual(['fig-1', 'fig-2']);
  });

  it('重新计数值只认 IHDR 与 tEXt mxfile', () => {
    expect(pngWidth(png(1831))).toBe(1831);
    expect(hasEmbeddedSource(png(1831, 1574, MXFILE))).toBe(true);
    // 用户手工换过的图：没有内嵌源（没有 mxfile 的 tEXt chunk）。
    expect(hasEmbeddedSource(png(1831))).toBe(false);
    // 坏字节一律保守判定（宁可不重渲，也不覆盖用户的图）。
    expect(hasEmbeddedSource(new Uint8Array([1, 2, 3]))).toBe(false);
    expect(hasEmbeddedSource(undefined)).toBe(false);
  });

  it('跳过人工替换的 PNG：绝不覆盖，且不调渲染', async () => {
    const fs = {
      files: {
        'output/figures/fig-manual.json': JSON.stringify(SPEC),
        // 我们自己画的旧图（有内嵌源，640px 宽）
        'output/figures/fig-old.json': JSON.stringify(SPEC),
        'output/figures/fig-old.png': png(640, 550, MXFILE),
        // 用户用自己的图替换过：PNG 里没有内嵌源
        'output/figures/fig-manual.png': png(1200, 800),
      } as Record<string, Uint8Array | string>,
    };
    const { api, renderCalls } = makeApi(fs);
    const result = await rerenderProjectFigures({ sessionId: 'sess', api });
    expect(result.rendered).toEqual(['fig-old']);
    expect(renderCalls.map((c) => c.path)).toEqual([renderTargetPath('fig-old')]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ name: 'fig-manual', code: 'MANUAL_EDIT' }),
    ]);
    // 人工替换的 PNG 字节没变。
    expect((fs.files['output/figures/fig-manual.png'] as Uint8Array).length).toBe(png(1200, 800).length);
  });

  it('跳过素材占位图（pending-）：它们没有 .json 源，但不算「无结构化源」', async () => {
    const fs = {
      files: {
        'output/figures/fig-old.json': JSON.stringify(SPEC),
        'output/figures/fig-old.png': png(640, 550, MXFILE),
        'output/figures/pending-营业执照（副本）-1c0255ca.png': png(1803, 2550, MXFILE),
      } as Record<string, Uint8Array | string>,
    };
    const { api, renderCalls } = makeApi(fs);
    const result = await rerenderProjectFigures({ sessionId: 'sess', api });
    expect(renderCalls.map((c) => c.path)).toEqual([renderTargetPath('fig-old')]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ name: 'pending-营业执照（副本）-1c0255ca', code: 'PLACEHOLDER' }),
    ]);
    expect(summarizeFigureBatch(result)).toContain('素材占位 1');
  });

  it('跳过没有 .json 的图（只有 .png / 只有 .drawio），不凭空造图', async () => {    const fs = {
      files: {
        'output/figures/fig-png-only.png': png(640, 550, MXFILE),
        'output/figures/fig-drawio-only.drawio': '<mxfile/>',
        'output/figures/fig-json-only.json': JSON.stringify(SPEC),
        'output/figures/fig-bad.json': '{"nodes":[]}',
        'output/figures/fig-bad.png': png(640, 550, MXFILE),
      } as Record<string, Uint8Array | string>,
    };
    const { api, renderCalls } = makeApi(fs);
    const result = await rerenderProjectFigures({ sessionId: 'sess', api });
    expect(renderCalls).toEqual([]);
    expect(result.rendered).toEqual([]);
    const codes = Object.fromEntries(result.skipped.map((s) => [s.name, s.code]));
    expect(codes).toEqual({
      'fig-png-only': 'NO_SOURCE',
      'fig-drawio-only': 'NO_PNG',
      'fig-json-only': 'NO_PNG',
      'fig-bad': 'BAD_SOURCE',
    });
    // 跳过的原因要写清楚，不是一句"跳过"。
    for (const skip of result.skipped) expect(skip.reason.length).toBeGreaterThan(8);
  });

  it('不改编任何正文：只写 output/figures/<name>.png，md 内容原样', async () => {
    const md = '# 技术方案\n\n![系统总体架构](figures/fig-old.png)\n';
    const fs = {
      files: {
        'output/manuscript/05-技术方案.md': md,
        'output/figures/fig-old.json': JSON.stringify(SPEC),
        'output/figures/fig-old.drawio': '<mxfile/>',
        'output/figures/fig-old.png': png(640, 550, MXFILE),
      } as Record<string, Uint8Array | string>,
    };
    const { api, writes } = makeApi(fs);
    await rerenderProjectFigures({ sessionId: 'sess', api });
    expect(writes).toEqual([renderTargetPath('fig-old')]);
    expect(writes.every((path) => path.startsWith('output/figures/') && path.endsWith('.png'))).toBe(true);
    expect(fs.files['output/manuscript/05-技术方案.md']).toBe(md);
    // .json / .drawio 也一字未改。
    expect(fs.files['output/figures/fig-old.drawio']).toBe('<mxfile/>');
    expect(fs.files['output/figures/fig-old.json']).toBe(JSON.stringify(SPEC));
  });

  it('失败进清单：渲染 IPC 失败 / 出图尺寸不是目标，都点名到文件+原因', async () => {
    const base = {
      'output/figures/fig-a.json': JSON.stringify(SPEC),
      'output/figures/fig-a.png': png(640, 550, MXFILE),
      'output/figures/fig-b.json': JSON.stringify(SPEC),
      'output/figures/fig-b.png': png(640, 550, MXFILE),
    };
    const failing = makeApi({ files: { ...base } }, { failRender: '没有写入权限' });
    const failed = await rerenderProjectFigures({ sessionId: 'sess', api: failing.api });
    expect(failed.rendered).toEqual([]);
    expect(failed.failed.map((f) => f.name)).toEqual(['fig-a', 'fig-b']);
    expect(failed.failed[0].reason).toContain('没有写入权限');

    // 渲染"成功"但出图还是 1x（a40fba5 之前的静默 bug）：按失败算，不谎报成功。
    const silent = makeApi({ files: { ...base } }, { renderedWidth: 640 });
    const result = await rerenderProjectFigures({ sessionId: 'sess', api: silent.api });
    expect(result.rendered).toEqual([]);
    expect(result.failed).toHaveLength(2);
    expect(result.failed[0].reason).toContain(`不是目标 ${TARGET_WIDTH}px`);
    expect(summarizeFigureBatch(result)).toContain('失败 2 张');
  });

  it('按口径出图并给进度 1/2、2/2；重跑幂等（结果一致、仍只有 PNG 被写）', async () => {
    const fs = {
      files: {
        'output/figures/fig-a.json': JSON.stringify(SPEC),
        'output/figures/fig-a.png': png(640, 550, MXFILE),
        'output/figures/fig-b.json': JSON.stringify(SPEC),
        'output/figures/fig-b.png': png(640, 550, MXFILE),
      } as Record<string, Uint8Array | string>,
    };
    const { api, renderCalls } = makeApi(fs);
    const progress: string[] = [];
    const first = await rerenderProjectFigures({
      sessionId: 'sess',
      api,
      onProgress: ({ done, total, name }) => progress.push(`${done}/${total} ${name}`),
    });
    expect(progress).toEqual(['1/2 fig-a', '2/2 fig-b']);
    expect(first.rendered).toEqual(['fig-a', 'fig-b']);
    expect(first.alreadyAtTarget).toEqual([]);
    // 渲染请求带的是打印口径，且内嵌源一起刷新。
    for (const call of renderCalls) {
      expect(call.width).toBe(TARGET.width);
      expect(call.height).toBe(TARGET.height);
      expect(call.scale).toBeCloseTo(TARGET.scale, 10);
      expect(call.sourceXml).toContain('<mxfile');
    }

    const second = await rerenderProjectFigures({ sessionId: 'sess', api });
    expect(second.rendered).toEqual(first.rendered);
    expect(second.skipped).toEqual(first.skipped);
    expect(second.failed).toEqual([]);
    // 幂等证据：第二遍认得出"重渲前已经是目标宽度"，尺寸没变。
    expect(second.alreadyAtTarget).toEqual(['fig-a', 'fig-b']);
    expect(pngWidth(fs.files['output/figures/fig-a.png'] as Uint8Array)).toBe(TARGET_WIDTH);
  });

  it('目录读不到时给明确 notice，不假装成功', async () => {
    const api = {
      workspaceList: async () => ({ ok: false as const, code: 'NO_WORKSPACE' as const, reason: '工作区未初始化' }),
      workspaceRead: async () => ({ ok: false as const, code: 'NO_WORKSPACE' as const, reason: 'x' }),
      workspaceReadBytes: async () => ({ ok: false as const, code: 'NO_WORKSPACE' as const, reason: 'x' }),
      renderDiagram: async () => ({ ok: false as const, code: 'NO_WORKSPACE' as const, reason: 'x' }),
    } as FigureBatchApi;
    const result = await rerenderProjectFigures({ sessionId: 'sess', api });
    expect(result.total).toBe(0);
    expect(result.notice).toContain('工作区未初始化');
    expect(summarizeFigureBatch(result)).toBe(result.notice);
  });

  it('结论与明细：成功/跳过分类/失败都摆出来', () => {
    const result: FigureBatchResult = {
      total: 3,
      rendered: ['fig-ok'],
      alreadyAtTarget: [],
      skipped: [{ name: 'fig-manual', code: 'MANUAL_EDIT', reason: '人工替换' }],
      failed: [{ name: 'fig-bad', reason: '没有写入权限' }],
      durationMs: 1234,
    };
    const summary = summarizeFigureBatch(result);
    expect(summary).toBe('重渲完成：成功 1 张，跳过 1 张（人工替换 1），失败 1 张');
    const lines = describeFigureBatch(result);
    expect(lines[0]).toContain('✓ fig-ok');
    expect(lines[1]).toContain('fig-manual');
    expect(lines[1]).toContain('人工替换');
    expect(lines[2]).toContain('✗ fig-bad');
    expect(lines[2]).toContain('没有写入权限');
  });
});
