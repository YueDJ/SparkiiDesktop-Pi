/**
 * 真机复现 3/3 — PDF 逐页出图 + 定位「图 8-1」那一页。
 *
 *   node spike/arch-redesign/e2e/03-pages.mjs <after.pdf> <outDir> [scale]
 *
 * 用仓库里已有的 pdfjs-dist + @napi-rs/canvas（没新增依赖）：页数、逐页文字、
 * 逐页 PNG（默认 scale 2 = 144dpi，与之前几批的页图同口径）。
 * 输出：
 *   pages/page-01.png … + pages.json { pageCount, pages:[{page, text 摘要, png}] }
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../../..');
const require = createRequire(join(ROOT, 'apps/desktop/package.json'));

const pdfjsPath = join(ROOT, 'apps/desktop/node_modules/pdfjs-dist/legacy/build/pdf.mjs');
const canvasDir = join(ROOT, 'node_modules/.pnpm', '@napi-rs+canvas@1.0.8/node_modules/@napi-rs/canvas');
const { createCanvas } = require(canvasDir);

const [pdfPath, outDir, scaleArg] = process.argv.slice(2);
if (!pdfPath || !outDir) {
  console.error('usage: node 03-pages.mjs <after.pdf> <outDir> [scale]');
  process.exit(2);
}
const scale = Number(scaleArg || 2);
const pagesDir = join(outDir, 'pages');
mkdirSync(pagesDir, { recursive: true });
if (!existsSync(pdfjsPath)) throw new Error(`pdfjs not found: ${pdfjsPath}`);

const pdfjs = await import(pathToFileURL(pdfjsPath).href);
const data = new Uint8Array(readFileSync(pdfPath));
const doc = await pdfjs.getDocument({ data, disableFontFace: true }).promise;

const pages = [];
for (let number = 1; number <= doc.numPages; number += 1) {
  const page = await doc.getPage(number);
  const viewport = page.getViewport({ scale });
  const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: context, viewport, canvas }).promise;
  const png = canvas.toBuffer('image/png');
  const file = join(pagesDir, `page-${String(number).padStart(2, '0')}.png`);
  writeFileSync(file, png);
  const text = await page.getTextContent();
  const flat = text.items.map((item) => item.str).join('');
  pages.push({
    page: number,
    px: { width: canvas.width, height: canvas.height },
    sha256: createHash('sha256').update(png).digest('hex').slice(0, 16),
    png: file,
    caption81: flat.includes('图8-1') || flat.includes('图 8-1'),
    arch: flat.includes('总体技术架构'),
    chars: flat.length,
  });
}

const summary = { pdf: pdfPath, pageCount: doc.numPages, scale, pages };
writeFileSync(join(outDir, 'pages.json'), JSON.stringify(summary, null, 2), 'utf8');

const hit = pages.filter((page) => page.caption81);
console.log(`pageCount=${doc.numPages}  scale=${scale}  页图 ${pages[0].px.width}×${pages[0].px.height}`);
for (const page of pages) {
  console.log(`p${String(page.page).padStart(2, '0')} ${page.px.width}×${page.px.height} chars=${String(page.chars).padStart(4)} ${page.caption81 ? '图8-1 ' : ''}${page.arch ? '总体技术架构' : ''}`);
}
if (hit.length) console.log(`图 8-1 在: ${hit.map((page) => page.png).join(', ')}`);
