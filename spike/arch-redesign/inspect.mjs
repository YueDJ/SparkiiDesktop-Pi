import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const exe = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = mkdtempSync(join(tmpdir(), 'insp-'));
const port = 9444;
spawn(exe, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
let v = null;
for (let i = 0; i < 150 && !v; i += 1) {
  try { v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await new Promise((r) => setTimeout(r, 100)); }
}
const ws = new WebSocket(v.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  const w = pending.get(m.id);
  if (!w) return;
  pending.delete(m.id);
  m.error ? w.reject(new Error(JSON.stringify(m.error))) : w.resolve(m.result);
};
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const n = ++id;
  pending.set(n, { resolve, reject });
  ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const t = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
await send('Page.enable', {}, sessionId);
await send('Emulation.setDeviceMetricsOverride', { width: 577, height: 520, deviceScaleFactor: 1, mobile: false }, sessionId);
await send('Page.navigate', { url: pathToFileURL(join(process.cwd(), 'out', process.argv[2] + '.html')).href }, sessionId);
await new Promise((r) => setTimeout(r, 500));
const expr = `(() => {
  const sel = '.conn, .conn .mid, .conn .inner, .cap, .gl, .frame, .layer, .main, .grid, .stack, .cell';
  const out = [];
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    out.push({
      cls: String(el.className),
      x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
      text: el.children.length === 0 ? (el.textContent || '').slice(0, 10) : '',
    });
  }
  return out;
})()`;
const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId);
const rows = res.result.value ?? [];
for (const row of rows) {
  if (process.argv[4] && !row.cls.includes(process.argv[4])) continue;
  console.log(`${row.cls.padEnd(22)} x=${String(row.x).padStart(4)} y=${String(row.y).padStart(4)} w=${String(row.w).padStart(4)} h=${String(row.h).padStart(3)} ${row.text}`);
}
await send('Browser.close');
ws.close();
