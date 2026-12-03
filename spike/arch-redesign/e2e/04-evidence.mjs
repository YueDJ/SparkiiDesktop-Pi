/**
 * 真机证据 — ① 证明 PDF 里那张图就是**本次重渲的 PNG**（逐字节）；
 * ② 把「图 8-1」那一页里的图区裁出来，方便一眼看版面。
 *
 *   node spike/arch-redesign/e2e/04-evidence.mjs <e2eOutDir>
 *
 * ① 的思路比"看起来像"硬：docx 把 PNG 原字节塞进 `word/media/`，所以比对
 *   `word/media/*` 与 `project/output/figures/*.png` 的 sha256 就能证明"页面里放的是哪张图"。
 * ② 用 @napi-rs/canvas 读页图，按品牌蓝（#2563EB）的成片像素找图区包围盒再裁，
 *   不靠猜坐标；裁出来存 `page-XX-figure.png`。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../../..');
const require = createRequire(join(ROOT, 'apps/desktop/package.json'));
const { loadImage, createCanvas } = require(join(ROOT, 'node_modules/.pnpm', '@napi-rs+canvas@1.0.8/node_modules/@napi-rs/canvas'));

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: node 04-evidence.mjs <e2eOutDir>');
  process.exit(2);
}
const sha = (buffer) => createHash('sha256').update(buffer).digest('hex');

/* ① docx 里的媒体 vs 项目里的 PNG */
const mediaDir = join(outDir, 'docx-media');
rmSync(mediaDir, { recursive: true, force: true });
execFileSync('unzip', ['-o', '-q', join(outDir, 'after.docx'), 'word/media/*', '-d', mediaDir]);
const media = readdirSync(join(mediaDir, 'word', 'media')).map((name) => ({
  name,
  sha256: sha(readFileSync(join(mediaDir, 'word', 'media', name))),
  bytes: readFileSync(join(mediaDir, 'word', 'media', name)).length,
}));
const figures = readdirSync(join(outDir, 'project', 'output', 'figures'))
  .filter((name) => name.endsWith('.png'))
  .map((name) => ({
    name,
    sha256: sha(readFileSync(join(outDir, 'project', 'output', 'figures', name))),
    bytes: readFileSync(join(outDir, 'project', 'output', 'figures', name)).length,
  }));
const mediaMatches = media.map((item) => {
  const same = figures.find((figure) => figure.sha256 === item.sha256);
  return { media: item.name, bytes: item.bytes, sha256: item.sha256.slice(0, 16), projectFigure: same?.name ?? null };
});

/* ② 页图里按品牌蓝找图区并裁出来 */
const BLUE = (r, g, b) => r < 0x60 && g < 0x90 && b > 0xc0;
const pages = JSON.parse(readFileSync(join(outDir, 'pages.json'), 'utf8')).pages;
const crops = [];
for (const page of pages) {
  if (!page.caption81) continue;
  const image = await loadImage(page.png);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  const { data, width, height } = context.getImageData(0, 0, image.width, image.height);
  let top = -1, bottom = -1, left = width, right = -1;
  for (let y = 0; y < height; y += 1) {
    let rowBlue = 0;
    let rowLeft = width, rowRight = -1;
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      if (BLUE(data[i], data[i + 1], data[i + 2])) {
        rowBlue += 1;
        if (x < rowLeft) rowLeft = x;
        if (x > rowRight) rowRight = x;
      }
    }
    if (rowBlue > 40) {
      if (top < 0) top = y;
      bottom = y;
      if (rowLeft < left) left = rowLeft;
      if (rowRight > right) right = rowRight;
    }
  }
  if (top < 0) continue;
  const margin = 10;
  const x0 = Math.max(0, left - margin);
  const y0 = Math.max(0, top - margin);
  const w = Math.min(width - x0, right - left + 2 * margin);
  const h = Math.min(height - y0, bottom - top + 2 * margin);
  const cropCanvas = createCanvas(w, h);
  cropCanvas.getContext('2d').drawImage(image, x0, y0, w, h, 0, 0, w, h);
  const file = join(outDir, `page-${String(page.page).padStart(2, '0')}-figure.png`);
  writeFileSync(file, cropCanvas.toBuffer('image/png'));
  crops.push({ page: page.page, file, box: { x: x0, y: y0, w, h }, pagePng: page.png });
  console.log(`p${page.page} 图区 ${w}×${h} @ (${x0},${y0}) -> ${file}`);
}

const evidence = { docx: join(outDir, 'after.docx'), mediaMatches, crops };
writeFileSync(join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2), 'utf8');
console.log(JSON.stringify(mediaMatches, null, 1));
console.log(existsSync(join(outDir, 'evidence.json')) ? '-> evidence.json' : 'evidence missing');
