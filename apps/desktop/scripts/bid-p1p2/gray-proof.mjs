/**
 * P2-6 灰度化证据：同一批 7 张图，上排=改前（p1b after，12px/单一蓝），
 * 下排=改后（12.67px + tone-0…5 明度/纹理/线型）；整页 `filter: grayscale(1)`。
 */
import { chromium } from '@playwright/test';
import { readFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve('../../');
// 复跑时用 env 指到两组图；默认值只给当前工作区的临时副本用。
const beforeDir = process.env.GRAY_BEFORE ?? join(ROOT, 'docs/superpowers/reports/p1b-figure-quality/after');
const afterDir = process.env.GRAY_AFTER ?? join(ROOT, 'tmp-real/figure-shots');
const outDir = process.env.GRAY_OUT ?? join(ROOT, 'tmp-real/evidence');
const names = ['emergency-flow', 'impl-org', 'impl-schedule', 'install-flow', 'iot-platform', 'ops-workflow', 'water-process'];
const dataUrl = (path) => `data:image/png;base64,${readFileSync(path).toString('base64')}`;
const cells = (dir) => names.map((name) => `<figure><img src="${dataUrl(join(dir, `${name}.png`))}"><figcaption>${name}</figcaption></figure>`).join('');
const html = `<!doctype html><meta charset="utf-8"><style>
body{margin:0;padding:18px;background:#fff;font-family:"Microsoft YaHei",sans-serif;color:#111}
h2{font-size:20px;margin:0 0 8px} .row{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:16px}
figure{margin:0;border:1px solid #ddd;padding:6px} img{width:100%;filter:grayscale(1);display:block}
figcaption{font-size:12px;color:#444;margin-top:4px}
</style><h2>改前（12px / 单一蓝，灰阶差 ≤10）</h2><div class="row">${cells(beforeDir)}</div>
<h2>改后（12.67px / fill 灰阶差 14–21 + 纹理 + 线型）</h2><div class="row">${cells(afterDir)}</div>`;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
await page.setContent(html, { waitUntil: 'load' });
await page.screenshot({ path: join(outDir, 'grayscale-proof.png'), fullPage: true });
await browser.close();
console.log('wrote', join(outDir, 'grayscale-proof.png'));
