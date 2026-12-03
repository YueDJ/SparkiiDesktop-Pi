/**
 * 真机复现 1/3 — 把协和项目**复制**一份，再用产品同一条路径重渲全部结构图。
 *
 *   node spike/arch-redesign/e2e/01-rerender.mjs <projectDir> <outProjectDir>
 *
 * 复制（不碰原目录）+ 对 `output/figures/*.json` 逐个：`normalizeSpec()` → `toHtml()`
 * （架构/拓扑已经是等宽分层带）→ `htmlRenderTarget()` → 本机 Chromium 出图 1803px 宽，
 * 覆盖同名 `.png`。`.json` / `.drawio` 一律不动（与 `figure-batch.ts` 的产品口径一致）。
 */
import { register } from 'node:module';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../../..');
register(pathToFileURL(join(ROOT, 'spike/arch-redesign/tsloader.mjs')).href);
const SURFACE = pathToFileURL(join(ROOT, 'apps/desktop/agents/bid-writing/surface/')).href;
const { normalizeSpec } = await import(`${SURFACE}figure-converter.ts`);
const { toHtml, htmlRenderTarget } = await import(`${SURFACE}figure-html.ts`);

const [srcDir, dstDir] = process.argv.slice(2);
if (!srcDir || !dstDir) {
  console.error('usage: node 01-rerender.mjs <projectDir> <outProjectDir>');
  process.exit(2);
}
rmSync(dstDir, { recursive: true, force: true });
mkdirSync(dirname(dstDir), { recursive: true });
cpSync(srcDir, dstDir, { recursive: true });
console.log(`copied ${srcDir} -> ${dstDir}`);

/* ── 最小 CDP 客户端（与本机 Chrome 同一内核） ── */
const PORT = Number(process.env.CDP_PORT ?? 9345);
const BROWSERS = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
const exe = BROWSERS.find((p) => existsSync(p));
const profile = mkdtempSync(join(tmpdir(), 'e2e-'));
const child = spawn(exe, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--disable-gpu', '--hide-scrollbars', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' });
let version = null;
for (let i = 0; i < 200 && !version; i += 1) {
  try {
    version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  } catch {
    await new Promise((r) => setTimeout(r, 100));
  }
}
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0;
const pending = new Map();
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result);
};
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const n = ++seq;
  pending.set(n, { resolve, reject });
  ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
});

const figuresDir = join(dstDir, 'output', 'figures');
const specs = readdirSync(figuresDir).filter((name) => name.endsWith('.json')).sort();
const report = [];
for (const name of specs) {
  const raw = readFileSync(join(figuresDir, name), 'utf8');
  let spec;
  try {
    spec = normalizeSpec(JSON.parse(raw));
  } catch (error) {
    report.push({ name, skipped: `解析失败: ${error.message}` });
    continue;
  }
  if (!spec) {
    report.push({ name, skipped: '不是图表 spec' });
    continue;
  }
  const pngPath = join(figuresDir, `${name.replace(/\.json$/, '')}.png`);
  if (!existsSync(pngPath)) {
    report.push({ name, skipped: '没有同名 PNG（正文引不到它）' });
    continue;
  }
  const figure = toHtml(spec);
  const target = htmlRenderTarget(figure);
  const htmlPath = join(figuresDir, `.${name}.html`);
  writeFileSync(htmlPath, figure.html, 'utf8');

  const targetInfo = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId: targetInfo.targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width: figure.width, height: figure.height, deviceScaleFactor: target.scale, mobile: false, screenWidth: figure.width, screenHeight: figure.height }, sessionId);
  await send('Page.navigate', { url: pathToFileURL(htmlPath).href }, sessionId);
  for (let i = 0; i < 200; i += 1) {
    const ready = await send('Runtime.evaluate', { expression: 'window.__figureReadyState === true', returnByValue: true }, sessionId).catch(() => null);
    if (ready?.result?.value) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
  const png = Buffer.from(shot.data, 'base64');
  await send('Target.closeTarget', { targetId: targetInfo.targetId });
  rmSync(htmlPath, { force: true });

  const before = existsSync(pngPath) ? statSync(pngPath).size : 0;
  writeFileSync(pngPath, png);
  report.push({
    name,
    type: spec.type,
    title: spec.title,
    layoutBox: `${figure.width}×${figure.height}`,
    png: `${png.readUInt32BE(16)}×${png.readUInt32BE(20)}`,
    sha256: createHash('sha256').update(png).digest('hex').slice(0, 16),
    bytesBefore: before,
    bytesAfter: png.length,
  });
  console.log(`${name.padEnd(26)} ${String(spec.type).padEnd(12)} ${figure.width}×${figure.height} → ${png.readUInt32BE(16)}×${png.readUInt32BE(20)}`);
}
writeFileSync(join(dstDir, '..', 'rerender.json'), JSON.stringify(report, null, 2), 'utf8');
try { await send('Browser.close'); } catch { /* 已退出 */ }
ws.close();
child.kill();
console.log(`-> ${join(dstDir, '..', 'rerender.json')}`);
