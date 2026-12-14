/** 受影响页 antes/después：同一张 A4 页图左右并排（before=审计 47 页 / after=本轮 44 页）。 */
import { chromium } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve('../../');
// 复跑时可用 env 指到 tmp-real / 审计工作区；默认值只给当前工作区的临时副本用。
const beforeDir = process.env.PAGE_PAIRS_BEFORE ?? join(ROOT, 'tmp-real/audit-pages');
const afterDir = process.env.PAGE_PAIRS_AFTER ?? join(ROOT, 'tmp-real/p1p2b-pages/投标文件');
const outDir = process.env.PAGE_PAIRS_OUT ?? join(ROOT, 'tmp-real/page-pairs');
mkdirSync(outDir, { recursive: true });
const pairs = [
  ['01-cover', 'p01.png', 'page_01.png'],
  ['02-toc', 'p02.png', 'page_02.png'],
  ['05-chapter1', 'p06.png', 'page_05.png'],
  ['06-quote-table', 'p07.png', 'page_06.png'],
  ['07-table2-1', 'p09.png', 'page_07.png'],
  ['09-table2-2', 'p10.png', 'page_09.png'],
  ['20-section-space', 'p21.png', 'page_20.png'],
  ['28-figure-flow', 'p30.png', 'page_28.png'],
  ['38-table9-1', 'p42.png', 'page_38.png'],
];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 1000 }, deviceScaleFactor: 1 });
for (const [name, before, after] of pairs) {
  const b = `data:image/png;base64,${readFileSync(join(beforeDir, before)).toString('base64')}`;
  const a = `data:image/png;base64,${readFileSync(join(afterDir, after)).toString('base64')}`;
  const html = `<!doctype html><meta charset="utf-8"><style>
  body{margin:0;padding:14px;background:#fff;font-family:"Microsoft YaHei",sans-serif;color:#111}
  h1{font-size:18px;margin:0 0 10px} .pair{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  figure{margin:0} img{width:100%;border:1px solid #bbb;display:block}
  figcaption{font-size:13px;margin:4px 0 0;color:#333;font-weight:600}
  </style><h1>${name} · 前（审计 47 页） / 后（本轮 44 页）</h1>
  <div class="pair"><figure><img src="${b}"><figcaption>改前 · ${before}</figcaption></figure>
  <figure><img src="${a}"><figcaption>改后 · ${after}</figcaption></figure></div>`;
  await page.setContent(html, { waitUntil: 'load' });
  await page.screenshot({ path: join(outDir, `${name}.png`), fullPage: true });
  console.log('wrote', name);
}
await browser.close();
