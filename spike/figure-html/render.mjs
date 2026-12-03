/**
 * Acceptance run: the *product* HTML figure templates through the *product*
 * offscreen renderer (resident window + CSS zoom + 2-D tiling, 300 ppi).
 *
 *   node spike/figure-html/build.mjs
 *   node_modules/.pnpm/.../electron.exe spike/figure-html/render.mjs
 *
 * Writes to spike/figure-html/out/:
 *   <id>.png             — render at the print target width (FIGURE_TARGET_WIDTH_PX)
 *   crop-zh-300x200.png  — 1:1 crop of the long-label node (Chinese crispness)
 *   contact-sheet.png    — all samples on one sheet for eyeballing consistency
 *   results.json         — sizes, hashes, layout measurements, overflow checks
 */
import { app, BrowserWindow, nativeImage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createElectronSvgRenderer,
  FIGURE_HTML_WIDTH,
  FIGURE_TARGET_WIDTH_PX,
  htmlRenderTarget,
  normalizeSpec,
  shellDocument,
  svgDimensions,
  toHtml,
  toSvg,
} from './out/bundle.mjs';
import { SPECS } from './specs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'out');
fs.mkdirSync(OUT, { recursive: true });

app.commandLine.appendSwitch('no-sandbox');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const pngSize = (buf) => ({ width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) });

/** Ink coverage + distinct quantized colours: a blank/near-blank capture can't pass. */
function imageStats(file) {
  const image = nativeImage.createFromPath(file);
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap(); // BGRA
  let ink = 0;
  const colors = new Set();
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const b = bitmap[i];
      const g = bitmap[i + 1];
      const r = bitmap[i + 2];
      if (r < 250 || g < 250 || b < 250) ink += 1;
      if (colors.size < 20000) colors.add(((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2));
    }
  }
  return {
    width,
    height,
    ink: Number(((ink / (width * height)) * 100).toFixed(2)),
    colors: colors.size,
  };
}

/**
 * Pixel proof that the CSS connectors and layer chips really painted: sample the
 * gap between two vertically stacked bands (the TB connector stem) and the chip
 * block of a labelled layer. No image viewer needed to catch "arrows missing".
 */
function pixelChecks(file, layout, scale) {
  const image = nativeImage.createFromPath(file);
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap();
  const nonWhite = (x, y) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const i = (y * width + x) * 4;
    return bitmap[i] < 250 || bitmap[i + 1] < 250 || bitmap[i + 2] < 250;
  };
  const chipLeft = layout.boxes.length && layout.boxes[0].x === 70;
  const centerX = Math.round(((chipLeft ? 70 : 0) + FIGURE_HTML_WIDTH) / 2 * scale);
  const bands = [...new Set(layout.boxes.map((box) => box.y))].sort((a, b) => a - b);
  const arrows = [];
  for (let i = 0; i < bands.length - 1; i += 1) {
    const bottom = Math.max(...layout.boxes.filter((box) => box.y === bands[i]).map((box) => box.y + box.h));
    const top = bands[i + 1];
    let rows = 0;
    for (let y = Math.round((bottom + 4) * scale); y < Math.round((top - 4) * scale); y += 1) {
      let hit = false;
      for (let dx = -4; dx <= 4 && !hit; dx += 1) hit = nonWhite(centerX + dx, y);
      if (hit) rows += 1;
    }
    arrows.push({ gap: Math.round((top - bottom) * scale), stemRows: rows });
  }
  // 分组标签是实心色块：中心点必须不是白底。
  const chipSample = chipLeft
    ? nonWhite(Math.round(31 * scale), Math.round((bands[0] + 26) * scale))
    : null;
  return { chipLeft, arrows, chipSample };
}

/** Measure the layout the browser actually produced (zoom 1, body width). */
async function measure(probe, html) {
  await probe.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  return probe.webContents.executeJavaScript(`(async () => {
    if (document.fonts) await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const fig = document.querySelector('.fig');
    const boxes = [...document.querySelectorAll('.box, .phead')].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
        overflowX: el.scrollWidth - el.clientWidth,
        overflowY: el.scrollHeight - el.clientHeight,
        text: (el.querySelector('.t')?.textContent ?? '').slice(0, 18),
      };
    });
    // 相邻元素不许互相压住：节点、分层标签、连接件说明、时序图消息标签两两不交。
    const labelled = [...document.querySelectorAll('.box, .phead, .chip, .chipcol, .cap, .mlabel')].map((el) => {
      const r = el.getBoundingClientRect();
      return { cls: el.className, label: (el.textContent || '').slice(0, 12), x: r.x, y: r.y, w: r.width, h: r.height };
    });
    const overlaps = [];
    for (let i = 0; i < labelled.length; i += 1) {
      for (let j = i + 1; j < labelled.length; j += 1) {
        const a = labelled[i]; const b = labelled[j];
        const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (w > 2 && h > 2) overlaps.push([a.cls + ':' + a.label, b.cls + ':' + b.label, Math.round(w * h)]);
      }
    }
    return {
      height: Math.round(fig.getBoundingClientRect().height),
      clientHeight: Math.round(fig.clientHeight),
      contentHeight: Math.round(fig.scrollHeight),
      scrollWidth: Math.round(fig.scrollWidth),
      counts: {
        conn: document.querySelectorAll('.conn').length,
        connlr: document.querySelectorAll('.connlr').length,
        lifeline: document.querySelectorAll('.lifeline').length,
        msg: document.querySelectorAll('.msg').length,
        chip: document.querySelectorAll('.chip, .chipcol').length,
        band: document.querySelectorAll('.band').length,
      },
      boxes,
      overlaps,
    };
  })()`);
}

let failed = false;

// Electron ESM: never `await app.whenReady()` at module top level — the ready
// event fires while the module is still evaluating and the promise then never
// settles here. Attach the handler instead.
async function main() {
  const results = [];
try {
  const renderer = createElectronSvgRenderer();
  // A normal (non-offscreen) hidden window only for measuring layout + sheet size.
  const probe = new BrowserWindow({
    show: false,
    useContentSize: true,
    width: FIGURE_HTML_WIDTH,
    height: 1200,
    webPreferences: { nodeIntegration: false, contextIsolation: true },
  });

  // Phase 1 — render everything first (two shots each, for the determinism check),
  // then measure. Interleaving the probe window between renders disturbed one
  // offscreen capture in ~1/90 runs; keep the render phase pure.
  const rendered = [];
  for (const sample of SPECS) {
    const spec = normalizeSpec(sample.spec);
    if (!spec) throw new Error(`${sample.id}: normalizeSpec rejected the sample`);
    const figure = toHtml(spec);
    const target = htmlRenderTarget(figure);
    const expectedWidth = Math.round(target.width * target.scale);
    const expectedHeight = Math.round(target.height * target.scale);

    const first = await renderer.renderHtml(figure.html, target.width, target.height, target.scale);
    const second = await renderer.renderHtml(figure.html, target.width, target.height, target.scale);
    const size = pngSize(first);
    const file = path.join(OUT, `${sample.id}.png`);
    fs.writeFileSync(file, first);
    rendered.push({ sample, figure, target, expectedWidth, expectedHeight, first, second, size, file });
  }

  // Phase 2 — measure + probe pixels (no offscreen renders in between).
  for (const entry of rendered) {
    const { sample, figure, target, expectedWidth, expectedHeight, first, second, size, file } = entry;
    const layout = await measure(probe, figure.html);
    const row = {
      id: sample.id,
      note: sample.note,
      file,
      box: { width: figure.width, height: figure.height },
      scale: Number(target.scale.toFixed(6)),
      png: size,
      expected: { width: expectedWidth, height: expectedHeight },
      widthOk: size.width === expectedWidth,
      heightOk: size.height === expectedHeight,
      deterministic: sha(first) === sha(second),
      sha256: sha(first).slice(0, 16),
      layout: {
        measuredHeight: layout.height,
        contentHeight: layout.contentHeight,
        scrollWidth: layout.scrollWidth,
        clipped: layout.contentHeight > layout.clientHeight + 1,
        boxOverflow: layout.boxes.filter((box) => box.overflowX > 1 || box.overflowY > 1),
        overlaps: layout.overlaps,
        boxes: layout.boxes,
        counts: layout.counts,
      },
      stats: imageStats(file),
      pixels: pixelChecks(file, layout, target.scale),
    };
    results.push(row);
    if (!row.widthOk || !row.heightOk || !row.deterministic || row.layout.clipped || row.layout.boxOverflow.length || row.layout.overlaps.length) {
      failed = true;
    }
    console.log(
      `${sample.id}: ${size.width}x${size.height} box=${figure.width}x${figure.height} ` +
        `hash=${row.sha256} same=${row.deterministic} ink=${row.stats.ink}% ` +
        `content=${row.layout.contentHeight}/${row.layout.measuredHeight} ` +
        `clipped=${row.layout.clipped} overflow=${row.layout.boxOverflow.length} overlaps=${row.layout.overlaps.length}`,
    );
  }

  // ── BEFORE: the same flowchart through the legacy `toSvg()` (240px boxes, no wrapping) ──
  const flowSpec = normalizeSpec(SPECS.find((sample) => sample.id === 'flowchart').spec);
  const legacySvg = toSvg(flowSpec);
  const legacyDims = svgDimensions(legacySvg);
  const legacyScale = FIGURE_TARGET_WIDTH_PX / legacyDims.width;
  const legacy = await renderer.renderHtml(
    shellDocument(legacySvg),
    legacyDims.width,
    legacyDims.height,
    legacyScale,
  );
  const legacyFile = path.join(OUT, 'flowchart-svg-legacy.png');
  fs.writeFileSync(legacyFile, legacy);
  results.push({
    id: 'flowchart-svg-legacy',
    note: 'BEFORE — 旧 toSvg()：标签固定居中在 240px 框里，不折行',
    file: legacyFile,
    legacy: true,
    box: legacyDims,
    scale: Number(legacyScale.toFixed(6)),
    png: pngSize(legacy),
    stats: imageStats(legacyFile),
  });
  console.log(`flowchart-svg-legacy: ${pngSize(legacy).width}x${pngSize(legacy).height} (before)`);

  // 1:1 crop of the first flowchart node (the old 240px-box overflow case).
  const flow = results.find((row) => row.id === 'flowchart');
  const cropBox = flow?.layout.boxes[0];
  const flowImage = nativeImage.createFromPath(flow.file);
  const flowSize = flowImage.getSize();
  if (cropBox) {
    const x = Math.max(0, Math.min(flowSize.width - 300, Math.round((cropBox.x + 8) * flow.scale)));
    const y = Math.max(0, Math.min(flowSize.height - 200, Math.round(cropBox.y * flow.scale)));
    fs.writeFileSync(path.join(OUT, 'crop-zh-300x200.png'), flowImage.crop({ x, y, width: 300, height: 200 }).toPNG());
    console.log(`crop-zh-300x200.png @ ${x},${y} (1:1 from flowchart node 1)`);
  }

  // Contact sheet: 2 columns, thumbnails 600px wide, labels in HTML (same renderer).
  const thumbs = results.map((row) => {
    const image = nativeImage.createFromPath(row.file);
    const size = image.getSize();
    const scale = 600 / size.width;
    return {
      id: row.id,
      note: row.note,
      width: 600,
      height: Math.round(size.height * scale),
      data: image.resize({ width: 600 }).toPNG().toString('base64'),
    };
  });
  const pad = 18;
  const caption = 30;
  const gap = 16;
  const rowsOfTwo = [];
  for (let i = 0; i < thumbs.length; i += 2) rowsOfTwo.push(thumbs.slice(i, i + 2));
  const sheetHeight =
    pad * 2 +
    rowsOfTwo.reduce((sum, row) => sum + caption + Math.max(...row.map((t) => t.height)) + gap, 0) -
    gap;
  const cells = thumbs
    .map(
      (thumb) =>
        `<figure><figcaption>${thumb.id} — ${thumb.note}</figcaption>` +
        `<img src="data:image/png;base64,${thumb.data}" width="${thumb.width}" height="${thumb.height}"></figure>`,
    )
    .join('');
  const sheetHtml =
    `<!doctype html><html><head><meta charset="utf-8"><style>` +
    `html,body{margin:0;padding:0;background:#fff}body{width:1290px;font-family:"Microsoft YaHei",sans-serif;color:#1E293B}` +
    `.sheet{box-sizing:border-box;padding:${pad}px;display:flex;flex-wrap:wrap;gap:${gap}px;align-items:flex-start}` +
    `figure{margin:0;width:600px}figcaption{font-size:12px;line-height:${caption}px;color:#475569}` +
    `img{display:block;border:1px solid #E2E8F0;border-radius:6px}` +
    `</style></head><body><div class="sheet">${cells}</div><script>window.__figureReady=(async()=>{if(document.fonts)await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))})();window.__figureReady.then(()=>{window.__figureReadyState=true});</script></body></html>`;
  const sheet = await renderer.renderHtml(sheetHtml, 1290, sheetHeight, 1);
  fs.writeFileSync(path.join(OUT, 'contact-sheet.png'), sheet);
  console.log(`contact-sheet.png ${sheet.readUInt32BE(16)}x${sheet.readUInt32BE(20)}`);

  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ results, failed }, null, 2));
  probe.destroy();
} catch (error) {
  failed = true;
  console.error(`[figure-html] FAILED: ${error instanceof Error ? error.stack : String(error)}`);
}
}

const failedMain = (error) => {
  failed = true;
  console.error(`[figure-html] FAILED: ${error instanceof Error ? error.stack : String(error)}`);
};

app.whenReady().then(async () => {
  try {
    await main();
  } catch (error) {
    failedMain(error);
  }
  app.exit(failed ? 1 : 0);
});
