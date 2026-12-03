/**
 * Step 3 — 像素体检 + 拼版。
 *
 * 我看不到图（也不该靠"看起来对"交付），所以把"真的画出来了"落到像素上：
 *  - `rightFlush`：PNG 最右列有没有墨。层带要铺到版心右边界，最后一格不许留空边；
 *  - `bands`：按行统计墨覆盖率，数出"横带"条数——等宽层带一定是一段实、一段虚地交替；
 *  - `chip`：层名色块中心是否是我们调色板的实心蓝（不是白底、不是 1px 线）；
 *  - `stems`：层间通道里中线附近有没有竖线像素（箭头真的画出来了）；
 *  - `ink` / `colors`：墨覆盖率与量化色数（空白图 / 纯线条图过不了）。
 *
 * 用法：node spike/arch-redesign/audit.mjs
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'out');
const PORT = Number(process.env.CDP_PORT ?? 9446);
const BROWSERS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];

const browserExe = BROWSERS.find((path) => existsSync(path));
const profile = mkdtempSync(join(tmpdir(), 'figaudit-'));
const child = spawn(
  browserExe,
  [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--disable-gpu',
    '--hide-scrollbars',
    '--allow-file-access-from-files',
    '--force-color-profile=srgb',
    'about:blank',
  ],
  { stdio: 'ignore' },
);
let version = null;
for (let i = 0; i < 150 && !version; i += 1) {
  try {
    version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
let id = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result);
};
const send = (method, params = {}, sessionId) =>
  new Promise((resolve, reject) => {
    const next = ++id;
    pending.set(next, { resolve, reject });
    ws.send(JSON.stringify({ id: next, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

const index = JSON.parse(readFileSync(join(OUT, 'index.json'), 'utf8'));

/* ── 1) 像素体检：把 PNG 画进 canvas 读像素 ── */

const probe = join(OUT, 'pixcheck.html');
writeFileSync(
  probe,
  `<!doctype html><meta charset="utf-8"><body>${index.samples
    .map((sample) => `<img id="${sample.id}" src="${sample.id}.png">`)
    .join('')}</body>`,
  'utf8',
);

const target = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
await send('Page.enable', {}, sessionId);
await send('Emulation.setDeviceMetricsOverride', { width: 2000, height: 1600, deviceScaleFactor: 1, mobile: false }, sessionId);
await send('Page.navigate', { url: pathToFileURL(probe).href }, sessionId);
await new Promise((resolve) => setTimeout(resolve, 600));

const PIXEL_AUDIT = `(async () => {
  const out = [];
  for (const img of document.images) {
    if (!img.complete) await img.decode();
    const w = img.naturalWidth, h = img.naturalHeight;
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const px = ctx.getImageData(0, 0, w, h).data;
    const inked = (x, y) => { const i = (y * w + x) * 4; return px[i] < 250 || px[i + 1] < 250 || px[i + 2] < 250; };
    let ink = 0, rightInk = 0;
    const colors = new Set();
    const rowInk = new Array(h).fill(0);
    for (let y = 0; y < h; y += 1) {
      let last = -1;
      for (let x = 0; x < w; x += 1) {
        const i = (y * w + x) * 4;
        const r = px[i], g = px[i + 1], b = px[i + 2];
        if (r < 250 || g < 250 || b < 250) { ink += 1; rowInk[y] += 1; last = x; }
        if (colors.size < 60000 && (x % 3 === 0) && (y % 3 === 0)) colors.add(((r >> 2) << 12) | ((g >> 2) << 10) | (b >> 2));
      }
      if (last >= w - 4) rightInk += 1;
    }
    // 横带：一行的墨覆盖率 > 6% 算"实"（格子/框线/字），否则算"虚"（层间通道）
    const dense = rowInk.map((count) => count / w > 0.06);
    let bands = 0;
    for (let y = 1; y < h; y += 1) if (dense[y] && !dense[y - 1]) bands += 1;
    // 层名色块：最左侧 20px 里的蓝色像素（是实心块，不是描边）
    let chipRows = 0;
    for (let y = 0; y < h; y += 1) {
      const i = (y * w + 12) * 4;
      if (px[i] < 120 && px[i + 1] < 150 && px[i + 2] > 180) chipRows += 1;
    }
    // 竖线：中线 ±6px 窗口里非白的行数（箭头没画出来时这里会接近 0）
    const stems = [];
    const centerFrom = Math.round(w * 0.38), centerTo = Math.round(w * 0.62);
    for (let y = 0; y < h; y += 1) {
      let hit = false;
      for (let x = centerFrom; x < centerTo && !hit; x += 1) if (!dense[y] && inked(x, y)) hit = true;
      if (hit) stems.push(y);
    }
    out.push({
      id: img.id, w, h,
      ink: Math.round((ink / (w * h)) * 1000) / 10,
      colors: colors.size,
      rightFlushRows: rightInk,
      rightFlush: rightInk > h * 0.3,
      bands,
      chipBlueRows: chipRows,
      chipBlue: chipRows > h * 0.15,
      gapInkRows: stems.length,
    });
  }
  return out;
})()`;

const measured = await send('Runtime.evaluate', { expression: PIXEL_AUDIT, awaitPromise: true, returnByValue: true }, sessionId);
const pixels = measured.result.value ?? [];
for (const row of pixels) {
  console.log(
    `${row.id.padEnd(8)} ${row.w}×${row.h}  墨 ${row.ink}%  色 ${row.colors}  ` +
      `横带 ${row.bands}  右边界贴边 ${row.rightFlush ? '是' : '否'}(${row.rightFlushRows}行)  ` +
      `层名块 ${row.chipBlue ? '实心蓝' : '无/少'}(${row.chipBlueRows}行)  通道内墨 ${row.gapInkRows} 行`,
  );
}

/* ── 2) 拼版：四张图 + 题注，一张截图 ── */

const results = JSON.parse(readFileSync(join(OUT, 'results.json'), 'utf8'));
const auditOf = (id) => results.samples.find((sample) => sample.id === id);
const sheet = join(OUT, 'contact-sheet.html');
const card = (sample) => {
  const result = auditOf(sample.id);
  return `<figure><img src="${sample.id}.png"><figcaption><b>${sample.label}</b><br>
    ${result.px.width}×${result.px.height}px · 布局盒 ${sample.width}×${sample.height} · ${result.msPerRender}ms ·
    溢出 ${result.audit.overflows} / 重叠 ${result.audit.overlaps} / 裁切 ${result.audit.clipped ? '有' : '无'}</figcaption></figure>`;
};
writeFileSync(
  sheet,
  `<!doctype html><meta charset="utf-8"><style>
   body{margin:0;padding:20px;background:#fff;font:14px/1.5 "Microsoft YaHei",sans-serif;color:#1E293B}
   h1{font-size:20px;margin:0 0 4px}p{margin:0 0 16px;color:#475569;font-size:13px}
   .grid{display:grid;grid-template-columns:1fr 1fr;gap:18px}
   figure{margin:0}img{width:100%;border:1px solid #CBD5E1;border-radius:6px;display:block}
   figcaption{font-size:12px;line-height:1.45;color:#475569;padding-top:6px}
   </style><h1>8.3 总体技术架构 · 架构图三版设计稿（同一份 spec）</h1>
   <p>旧版对照在左上：卡片宽度跟着文字长短走。其余三版层带铺满 577 逻辑 px，层内格子等宽等高、文字折行。</p>
   <div class="grid">${index.samples.filter((sample) => sample.inSheet).map(card).join('')}</div>`,
  'utf8',
);

await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false }, sessionId);
await send('Page.navigate', { url: pathToFileURL(sheet).href }, sessionId);
await new Promise((resolve) => setTimeout(resolve, 800));
const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, sessionId);
const png = Buffer.from(shot.data, 'base64');
writeFileSync(join(OUT, 'contact-sheet.png'), png);
console.log(`contact-sheet ${png.readUInt32BE(16)}×${png.readUInt32BE(20)} -> spike/arch-redesign/out/contact-sheet.png`);
console.log(`pixels -> spike/arch-redesign/out/pixels.json`);
writeFileSync(join(OUT, 'pixels.json'), JSON.stringify(pixels, null, 2), 'utf8');

await send('Browser.close');
ws.close();
child.kill();
