/**
 * Step 2 — 真机出图 + DOM 审计（300 ppi）。
 *
 * 用本机 Chrome/Edge 的 DevTools 协议（Node 22 自带 fetch + WebSocket，零依赖）
 * 按 `htmlRenderTarget()` 给的口径出图：布局盒 577×H → deviceScaleFactor = 1803/577
 * → PNG 正好 1803px 宽（与产品的离屏 Electron 渲染器同一套倍数语义）。
 *
 * 每张图做三件事：
 *  1. 量（`getBoundingClientRect` + `scrollWidth/Height`）：溢出、重叠、贴边、字号；
 *  2. 出图（`Page.captureScreenshot`），顺带记 sha256 与两轮耗时；
 *  3. 复现（同一 HTML 重新加载再出一张）：哈希不同就是不确定性。
 *
 * 用法：node spike/arch-redesign/render.mjs
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'out');
const PORT = Number(process.env.CDP_PORT ?? 9333);
const BROWSERS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];

/* ─────────────── 最小 CDP 客户端 ─────────────── */

async function launchBrowser() {
  const exe = BROWSERS.find((path) => existsSync(path));
  if (!exe) throw new Error('no Chrome/Edge found');
  const profile = mkdtempSync(join(tmpdir(), 'figcdp-'));
  const child = spawn(
    exe,
    [
      '--headless=new',
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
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
  if (!version) throw new Error('browser did not expose CDP');
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const waiter = message.id ? pending.get(message.id) : undefined;
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
    else waiter.resolve(message.result);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const next = ++id;
      pending.set(next, { resolve, reject });
      ws.send(JSON.stringify({ id: next, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  return {
    exe,
    send,
    async close() {
      try {
        await send('Browser.close');
      } catch {
        /* 已经退了 */
      }
      ws.close();
      child.kill();
    },
  };
}

/* ─────────────── 页面里跑的审计脚本 ─────────────── */

const AUDIT = `(async () => {
  if (document.fonts) await document.fonts.ready;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const rect = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, r: r.right, b: r.bottom }; };
  const fig = document.querySelector('.fig');
  const figRect = rect(fig);
  const declared = Math.round(parseFloat(fig.style.height));
  // 溢出：scrollWidth/scrollHeight 超过客户区就是字被挤出去（不是"框变高"）
  const over = [];
  for (const el of document.querySelectorAll('.cell, .box, .chip, .cap, .gl, .ct, .cs')) {
    const dx = el.scrollWidth - el.clientWidth;
    const dy = el.scrollHeight - el.clientHeight;
    if (dx > 1 || dy > 1) over.push({ cls: el.className, text: (el.textContent || '').slice(0, 14), dx, dy });
  }
  // 重叠：格子与格子、标签与格子、色块与内容 两两求交（>2px² 记一条）
  const boxes = [...document.querySelectorAll('.cell, .box')].map((el) => ({ ...rect(el), text: (el.textContent || '').slice(0, 12) }));
  const caps = [...document.querySelectorAll('.cap, .gl')].map((el) => ({ ...rect(el), text: (el.textContent || '').slice(0, 12), cls: el.className }));
  const hits = [];
  const cross = (a, b) => Math.max(0, Math.min(a.r, b.r) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.y, b.y));
  for (let i = 0; i < boxes.length; i += 1) for (let j = i + 1; j < boxes.length; j += 1) {
    const area = cross(boxes[i], boxes[j]);
    if (area > 2) hits.push({ a: boxes[i].text, b: boxes[j].text, area: Math.round(area) });
  }
  for (const cap of caps) for (const box of boxes) {
    const area = cross(cap, box);
    if (area > 2) hits.push({ a: 'label:' + cap.text, b: box.text, area: Math.round(area) });
  }
  // 等宽/等高：同一层里的格子宽度、高度必须一致（0.5px 容差）
  const rows = [...document.querySelectorAll('.grid, .stack')];
  const uneven = [];
  for (const row of rows) {
    const cells = [...row.querySelectorAll('.cell')].map((el) => rect(el));
    for (const key of row.classList.contains('grid') ? ['w', 'h'] : ['w']) {
      const values = cells.map((c) => Math.round(c[key] * 10) / 10);
      const span = values.length ? Math.max(...values) - Math.min(...values) : 0;
      if (span > 0.5) uneven.push({ row: row.className, key, span: Math.round(span * 10) / 10 });
    }
  }
  // 贴边：最右的盒子右边必须落在版心右边界上（不留空边）
  const rightMost = Math.max(...boxes.map((b) => b.r), 0);
  const leftMost = Math.min(...boxes.map((b) => b.x), figRect.r);
  // 字号：图里出现的所有字号（含继承）最小值
  const sizes = new Set();
  for (const el of document.querySelectorAll('.fig *')) {
    if ((el.textContent || '').trim() && el.children.length === 0) sizes.add(parseFloat(getComputedStyle(el).fontSize));
  }
  return {
    declared,
    figHeight: Math.round(figRect.h),
    scrollHeight: fig.scrollHeight,
    clipped: fig.scrollHeight > declared + 1,
    cells: boxes.length,
    cellWidths: [...new Set(boxes.map((b) => Math.round(b.w * 10) / 10))].sort((a, b) => a - b),
    cellHeights: [...new Set(boxes.map((b) => Math.round(b.h * 10) / 10))].sort((a, b) => a - b),
    overflows: over.length,
    overflowSamples: over.slice(0, 4),
    overlaps: hits.length,
    overlapSamples: hits.slice(0, 4),
    uneven,
    rightEdge: Math.round(rightMost * 10) / 10,
    leftEdge: Math.round(leftMost * 10) / 10,
    fonts: [...sizes].sort((a, b) => a - b),
    minFont: Math.min(...sizes),
  };
})()`;

/* ─────────────── 主流程 ─────────────── */

const index = JSON.parse(readFileSync(join(OUT, 'index.json'), 'utf8'));
const browser = await launchBrowser();
const results = [];

for (const sample of index.samples) {
  const url = pathToFileURL(sample.file).href;
  const shots = [];
  let audit = null;
  let ms = 0;
  for (let pass = 0; pass < 2; pass += 1) {
    const started = Date.now();
    const target = await browser.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    await browser.send('Page.enable', {}, sessionId);
    await browser.send('Emulation.setDeviceMetricsOverride', {
      width: sample.width,
      height: sample.height,
      deviceScaleFactor: sample.scale,
      mobile: false,
      screenWidth: sample.width,
      screenHeight: sample.height,
    }, sessionId);
    await browser.send('Page.navigate', { url }, sessionId);
    for (let i = 0; i < 200; i += 1) {
      const ready = await browser.send(
        'Runtime.evaluate',
        { expression: 'window.__figureReadyState === true', returnByValue: true },
        sessionId,
      ).catch(() => null);
      if (ready?.result?.value) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (pass === 0) {
      const measured = await browser.send('Runtime.evaluate', { expression: AUDIT, awaitPromise: true, returnByValue: true }, sessionId);
      audit = measured.result.value;
    }
    const shot = await browser.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
    const png = Buffer.from(shot.data, 'base64');
    await browser.send('Target.closeTarget', { targetId: target.targetId });
    shots.push(png);
    ms += Date.now() - started;
  }
  const png = shots[0];
  const file = join(OUT, `${sample.id}.png`);
  writeFileSync(file, png);
  const hash = createHash('sha256').update(png).digest('hex');
  const same = shots.length === 2 && Buffer.compare(shots[0], shots[1]) === 0;
  results.push({
    id: sample.id,
    label: sample.label,
    png: file,
    px: { width: png.readUInt32BE(16), height: png.readUInt32BE(20) },
    sha256: hash,
    repeatable: same,
    msPerRender: Math.round(ms / shots.length),
    audit,
  });
  console.log(
    `${sample.id.padEnd(8)} ${String(png.readUInt32BE(16)) + '×' + png.readUInt32BE(20)}  ` +
      `${hash.slice(0, 12)}  ${Math.round(ms / shots.length)}ms  可复现=${same}  ` +
      `溢出=${audit.overflows} 重叠=${audit.overlaps} 裁切=${audit.clipped}`,
  );
}

await browser.close();
writeFileSync(join(OUT, 'results.json'), JSON.stringify({ browser: BROWSERS.find((p) => existsSync(p)), samples: results }, null, 2), 'utf8');
console.log('-> spike/arch-redesign/out/results.json');
