/**
 * P7 — generic SVG → PNG render capability (platform, NO business specifics).
 *
 * Renders an SVG string to PNG using a hidden, offscreen Electron BrowserWindow
 * (Chromium is already bundled — no extra dependency, no network, no version
 * drift). Optionally embeds a draw.io source XML into the PNG's `tEXt` chunk so
 * the exported image stays editable (draw.io "include a copy of my diagram").
 *
 * The caller (IPC layer) is responsible for Workspace Admission + audit on the
 * destination path; this service only does deterministic rendering + encoding.
 */
import { deflateSync } from 'node:zlib';
import { figurePrintScale } from '../../../shared/figure-print.js';
import {
  embedFigureProvenance,
  type FigureProvenance,
} from '../../../shared/artifacts/figure-provenance.js';

export interface RenderRequest {
  /** 手写/生成的 SVG（历史调用；`html` 优先）。 */
  svg?: string;
  /**
   * 自包含 HTML 文档（结构图的新渲染物，见 `figure-html.ts`）。
   * 给了它就整份用它，不再套 `shellDocument()`——模板自己带样式与 `<html>`。
   */
  html?: string;
  width?: number;
  height?: number;
  scale?: number;
  /** draw.io mxGraph source XML to embed (base64url of deflate). */
  sourceXml?: string;
  /**
   * P1 派生键（任务 §2）：`{ specHash, printProfile, renderer }` → PNG `tEXt` keyword
   * `sparkii`。给了就与 `mxfile` **并存**（`mxfile` 保留：图仍能在 draw.io 里编辑）。
   */
  provenance?: FigureProvenance;
}

export interface RenderResult {
  ok: boolean;
  png?: Buffer;
  error?: string;
}

/**
 * Minimal surface of the offscreen renderer (injectable for tests).
 *
 * `renderHtml` takes a self-contained HTML document — a plain SVG is just the
 * simplest document there is (see `shellDocument`), so the same capability
 * serves hand-written HTML and ECharts figures without a second entry point.
 *
 * `width`/`height` are the document's layout box in logical px at 96dpi;
 * `scale` is the pixel multiplier. The returned PNG must be exactly
 * `round(width * scale)` × `round(height * scale)` pixels.
 */
export interface OffscreenRenderer {
  renderHtml(html: string, width: number, height: number, scale: number): Promise<Buffer>;
}

/** Wrap an HTML/SVG fragment in the neutral white export shell. */
export function shellDocument(body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff}</style></head><body>${body}</body></html>`;
}

/** CRC32 for PNG chunks. */
function crc32(buf: Buffer): number {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** Insert a `tEXt` chunk with keyword `mxfile` right after the IHDR chunk. */
export function embedSourceXml(png: Buffer, sourceXml: string): Buffer {
  const encoded = deflateSync(Buffer.from(sourceXml, 'utf8')).toString('base64url');
  const keyword = Buffer.from('mxfile', 'ascii');
  const value = Buffer.from(encoded, 'ascii');
  const type = Buffer.from('tEXt', 'ascii');
  const data = Buffer.concat([keyword, Buffer.from([0]), value]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
  const chunk = Buffer.concat([length, type, data, crc]);
  // PNG signature (8) + IHDR length(4) + IHDR type(4) + IHDR data(13) + IHDR crc(4) = 33
  const insertAt = 33;
  return Buffer.concat([png.subarray(0, insertAt), chunk, png.subarray(insertAt)]);
}

/** Parse SVG width/height (numbers only) with sane fallback. */
export function svgDimensions(svg: string): { width: number; height: number } {
  const w = /width="(\d+(?:\.\d+)?)"/.exec(svg);
  const h = /height="(\d+(?:\.\d+)?)"/.exec(svg);
  const vb = /viewBox="\d+\s+\d+\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)"/.exec(svg);
  return {
    width: Math.min(4096, Math.max(1, Math.round(Number(w?.[1] ?? vb?.[1] ?? 800)))),
    height: Math.min(4096, Math.max(1, Math.round(Number(h?.[1] ?? vb?.[2] ?? 500)))),
  };
}

export function createRenderDiagramService(renderer: OffscreenRenderer) {
  return {
    async render(req: RenderRequest): Promise<RenderResult> {
      try {
        // 渲染源二选一：`html`（新口径，结构图模板）优先，否则退回 `svg`。
        const document = typeof req?.html === 'string' && req.html.trim() ? req.html : null;
        if (!document && (typeof req?.svg !== 'string' || !req.svg.trim())) {
          return { ok: false, error: 'html or svg required' };
        }
        const dims = document ? { width: 800, height: 500 } : svgDimensions(req.svg ?? '');
        const width = req.width ?? dims.width;
        const height = req.height ?? dims.height;
        // Default to the print target, never to a lossy "2x": a 640px wide
        // figure at scale 2 is only ~210 ppi once docx lays it out at the body
        // width. Callers may still pass an explicit scale (the bid surface does,
        // via shared/figure-print.ts) and that always wins.
        const scale = req.scale ?? figurePrintScale(width);
        // The SVG entry is a thin wrapper over the HTML one: same renderer,
        // same behaviour towards the caller (IPC `renderDiagram` is unchanged).
        let png = await renderer.renderHtml(document ?? shellDocument(req.svg ?? ''), width, height, scale);
        if (req.sourceXml) png = embedSourceXml(png, req.sourceXml);
        // 两段 tEXt 互不覆盖：`mxfile`（可编辑源）+ `sparkii`（派生键/出处）。
        if (req.provenance) png = embedFigureProvenance(png, req.provenance);
        return { ok: true, png };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export type RenderDiagramService = ReturnType<typeof createRenderDiagramService>;
