/**
 * 共用发送键（`ChatComposer` 的 `.ui-composer-send`）在雷达之外的量尺。
 *
 * 招标雷达那四张截图证明的是"雷达面板里"的样子；合同审核之外的其余对话面
 * （通用助手、知识问答、标书写作右栏、工作台）用的是同一份
 * `packages/ui/src/styles.css`，没有雷达的 `.tender-radar button` 重置，所以
 * 它们的禁用态过去只是被 `opacity:.35` 整体减光。这里直接挂共用件，把那份
 * 规则在浅/深 × 禁用/启用下的对比度记下来，作为"影响范围"的数字依据。
 *
 * 用法：node docs/memory-evidence/sendbtn-2026-12-04/ui-probe-composer.mjs [--label before|after]
 */
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const evidenceDir = fileURLToPath(new URL('.', import.meta.url));
const labelArg = process.argv.indexOf('--label');
const label = labelArg > 0 ? process.argv[labelArg + 1] : 'after';
const appDir = fileURLToPath(new URL('../../../apps/desktop/', import.meta.url));
const require = createRequire(join(appDir, 'package.json'));
const { build } = require('esbuild');
const { chromium } = await import(new URL('../../../apps/desktop/node_modules/@playwright/test/index.mjs', import.meta.url));

const temp = mkdtempSync(join(tmpdir(), 'sparkii-composer-'));
const entry = join(temp, 'probe.tsx');
const bundle = join(temp, 'probe.js');

writeFileSync(entry, `
import { createRoot } from 'react-dom/client';
import { ChatComposer } from '@sparkii/ui';
import { cssVariables, sparkiiLight, sparkiiDark } from '@sparkii/theme';
import '@sparkii/ui/styles.css';
import ${JSON.stringify(join(appDir, 'src/styles.css'))};

const tokens = document.createElement('style');
tokens.textContent = cssVariables(sparkiiLight) + '\\n' + cssVariables(sparkiiDark, '.dark');
document.head.appendChild(tokens);

createRoot(document.getElementById('root')).render(
  <div className="probe-shell" style={{ width: 720, padding: 24, background: 'var(--color-bg)', minHeight: '100vh' }}>
    <ChatComposer
      busy={false}
      workspacePath="C:/ws/demo"
      onChooseWorkspace={() => {}}
      onOpenWorkspace={() => {}}
      modelProps={{ model: 'deepseek-v4-flash', defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], thinkingLevel: 'medium', thinkingLevels: ['low', 'medium'], onModelChange() {}, onThinkingLevelChange() {} }}
      contextUsage={null}
      isCompacting={false}
      skills={[]}
      onSend={() => ({ ok: true })}
      onStop={() => {}}
    />
  </div>,
  document.getElementById('root'),
);
`);

await build({
  entryPoints: [entry], bundle: true, outfile: bundle, platform: 'browser', format: 'esm',
  jsx: 'automatic', loader: { '.css': 'css' }, absWorkingDir: appDir,
  nodePaths: [join(appDir, 'node_modules')], logLevel: 'silent',
  define: { 'process.env.NODE_ENV': '"production"' },
});

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><title>共用发送键</title><link rel="stylesheet" href="/probe.css"></head><body><div id="root"></div><script type="module" src="/probe.js"></script></body></html>`;
writeFileSync(join(temp, 'index.html'), html);
const server = createServer((req, res) => {
  if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  const name = req.url === '/' ? 'index.html' : req.url.slice(1);
  if (!['index.html', 'probe.js', 'probe.css'].includes(name)) { res.writeHead(404); res.end(); return; }
  const body = readFileSync(join(temp, name));
  const type = name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html';
  res.writeHead(200, { 'content-type': type }); res.end(body);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${server.address().port}/`;

const lin = (channel) => { const c = channel / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const luminance = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100; };
const hex = ([r, g, b]) => '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();

const report = { url, label, themes: {} };
const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
try {
  for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 800, height: 360 }, deviceScaleFactor: 2 });
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.evaluate((mode) => document.documentElement.classList.toggle('dark', mode === 'dark'), theme);
    await page.getByTestId('composer-input').waitFor();
    await page.mouse.move(5, 5);
    await page.waitForTimeout(300);
    const themeResult = {};
    for (const state of ['disabled', 'enabled']) {
      const input = page.getByTestId('composer-input');
      await input.fill(state === 'enabled' ? '帮我看看这条商机的评分' : '');
      await page.mouse.move(5, 5);
      await page.waitForTimeout(250);
      const button = page.getByTestId('composer-send');
      const withIcon = await button.screenshot();
      await button.evaluate((el) => { el.querySelector('svg').style.visibility = 'hidden'; });
      const withoutIcon = await button.screenshot();
      await button.evaluate((el) => { el.querySelector('svg').style.visibility = ''; });
      const pixels = await page.evaluate(async ({ a, b }) => {
        const load = async (base64) => createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
        const [imgA, imgB] = await Promise.all([load(a), load(b)]);
        const draw = (img) => { const canvas = new OffscreenCanvas(img.width, img.height); const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0); return ctx.getImageData(0, 0, img.width, img.height).data; };
        const dataA = draw(imgA); const dataB = draw(imgB);
        const icon = []; const bgCounts = new Map();
        for (let i = 0; i < dataA.length; i += 4) {
          const px = [dataA[i], dataA[i + 1], dataA[i + 2]];
          const delta = Math.abs(px[0] - dataB[i]) + Math.abs(px[1] - dataB[i + 1]) + Math.abs(px[2] - dataB[i + 2]);
          if (delta > 24) icon.push(px); else { const key = px.join(','); bgCounts.set(key, (bgCounts.get(key) ?? 0) + 1); }
        }
        const bg = ([...bgCounts.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? '0,0,0').split(',').map(Number);
        const dist = (p) => Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]);
        const farthest = icon.reduce((best, p) => (dist(p) > dist(best) ? p : best), icon[0] ?? bg);
        const core = icon.filter((p) => dist(p) >= dist(farthest) * 0.85);
        const mean = core.length ? core.reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1], acc[2] + p[2]], [0, 0, 0]).map((v) => Math.round(v / core.length)) : bg;
        return { bg, iconCore: mean, iconPixels: icon.length };
      }, { a: withIcon.toString('base64'), b: withoutIcon.toString('base64') });
      const computed = await button.evaluate((el) => { const s = getComputedStyle(el); return { background: s.backgroundColor, color: s.color, opacity: s.opacity, disabled: el.disabled }; });
      themeResult[state] = { computed, bg: hex(pixels.bg), icon: hex(pixels.iconCore), iconPixels: pixels.iconPixels, contrast: contrast(pixels.bg, pixels.iconCore) };
    }
    report.themes[theme] = themeResult;
    await page.close();
  }
  writeFileSync(join(evidenceDir, `${label}-composer-measure.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
  rmSync(temp, { recursive: true, force: true });
}
