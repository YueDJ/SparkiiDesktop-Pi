/**
 * Determinism probe: render the same HTML N times through the shipping renderer
 * and report byte hashes + pixel diffs (a hash diff alone can be 1 antialiased edge).
 *   node spike/figure-html/build.mjs && node spike/figure-html/run-probe.mjs [id]
 */
import { app, nativeImage } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElectronSvgRenderer, htmlRenderTarget, normalizeSpec, toHtml } from './out/bundle.mjs';
import { SPECS } from './specs.mjs';

app.commandLine.appendSwitch('no-sandbox');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'out');
const N = Number(process.env.PROBE_N ?? 5);
const only = process.argv.find((arg) => arg.startsWith('--only='))?.slice(7);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function analyse(a, b) {
  const ia = nativeImage.createFromBuffer(a);
  const ib = nativeImage.createFromBuffer(b);
  const sa = ia.getSize();
  const sb = ib.getSize();
  if (sa.width !== sb.width || sa.height !== sb.height) return { size: [sa, sb] };
  const pa = ia.toBitmap();
  const pb = ib.toBitmap();
  let count = 0;
  let minX = sa.width;
  let minY = sa.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < sa.height; y += 1) {
    for (let x = 0; x < sa.width; x += 1) {
      const i = (y * sa.width + x) * 4;
      if (pa[i] !== pb[i] || pa[i + 1] !== pb[i + 1] || pa[i + 2] !== pb[i + 2]) {
        count += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { count, bbox: count ? { minX, minY, maxX, maxY } : null };
}

async function main() {
  const renderer = createElectronSvgRenderer();
  const report = {};
  for (const sample of SPECS) {
    if (only && sample.id !== only) continue;
    const figure = toHtml(normalizeSpec(sample.spec));
    const target = htmlRenderTarget(figure);
    const shots = [];
    for (let i = 0; i < N; i += 1) {
      shots.push(await renderer.renderHtml(figure.html, target.width, target.height, target.scale));
    }
    const hashes = shots.map(sha);
    const unique = [...new Set(hashes)];
    const diffs = shots.slice(1).map((buf) => analyse(shots[0], buf));
    report[sample.id] = { hashes: hashes.map((h) => h.slice(0, 12)), unique: unique.length, diffs };
    console.log(
      `${sample.id}: uniqueHashes=${unique.length}/${N} ` +
        diffs.map((d) => (d.count ? `${d.count}px bbox=${JSON.stringify(d.bbox)}` : 'same')).join(' | '),
    );
    if (unique.length > 1) {
      const different = shots.findIndex((buf, i) => i > 0 && sha(buf) !== hashes[0]);
      fs.writeFileSync(path.join(OUT, `probe-${sample.id}-a.png`), shots[0]);
      fs.writeFileSync(path.join(OUT, `probe-${sample.id}-b.png`), shots[different]);
    }
  }
  fs.writeFileSync(path.join(OUT, 'determinism.json'), JSON.stringify(report, null, 2));
}

app.whenReady().then(async () => {
  try {
    await main();
  } catch (error) {
    console.error(error);
    app.exit(1);
    return;
  }
  app.exit(0);
});
