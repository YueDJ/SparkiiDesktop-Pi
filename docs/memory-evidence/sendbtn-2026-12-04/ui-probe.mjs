/**
 * 招标雷达聊天界面 · 发送键证据探针。
 *
 * 渲染真实的 TenderRadarSurface（不是手抄的标记），在 1280×800 下分别取
 * 浅色/深色 × 禁用（输入为空）/启用（输入有字）四张截图，并量：
 *  - 发送键的计算样式（background / color / opacity / 祖先 opacity 链）
 *  - 从截图像素里还原的"底色像素"与"图标像素"（差分：拍一张有图标、一张藏图标），
 *    据此算 WCAG 对比度 —— 图标彻底看不见时差分像素数为 0
 *  - 布局是否溢出（composer 卡片、工具条、按钮的矩形与滚动宽高）
 *  - 页面上其余按钮的颜色/透明度快照，用来证明这次改动只动了发送键
 *
 * 截图走 1 倍像素（真正的 1280×800 文件），量像素走 2 倍（细描边不吃抗锯齿的亏）。
 *
 * 用法：node docs/memory-evidence/sendbtn-2026-12-04/ui-probe.mjs [--label before|after]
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

const temp = mkdtempSync(join(tmpdir(), 'sparkii-sendbtn-'));
const entry = join(temp, 'probe.tsx');
const bundle = join(temp, 'probe.js');

writeFileSync(entry, `
import { createRoot } from 'react-dom/client';
import TenderRadarSurface from ${JSON.stringify(join(appDir, 'agents/tender-radar/surface/index.tsx'))};
import { RadarApi } from ${JSON.stringify(join(appDir, 'agents/tender-radar/surface/api-client.ts'))};
import { PersonalStore } from ${JSON.stringify(join(appDir, 'agents/tender-radar/surface/personal-store.ts'))};
import { ApprovalInboxProvider } from ${JSON.stringify(join(appDir, 'src/trust/ApprovalInbox.tsx'))};
import { TenderRadarMockTransport } from ${JSON.stringify(join(appDir, '../../packages/connectors/src/tender-radar/index.ts'))};
import { cssVariables, sparkiiLight, sparkiiDark } from '@sparkii/theme';
import '@sparkii/ui/styles.css';
import ${JSON.stringify(join(appDir, 'src/styles.css'))};

const tokens = document.createElement('style');
tokens.textContent = cssVariables(sparkiiLight) + '\\n' + cssVariables(sparkiiDark, '.dark');
document.head.appendChild(tokens);

const files = new Map();
const sealedValues = new Map();
let sealedCount = 0;
const sparkii = {
  createSession: async () => ({ ok: true, sessionId: 'radar-session' }),
  promptSession: async () => ({ ok: true }),
  abortChat: async () => ({ ok: true }),
  isolateSession: async () => ({ ok: true }),
  openChatSession: async () => ({ entries: [] }),
  getChatState: async () => ({ streaming: false, steering: [], followUp: [], contextUsage: null }),
  getChatSession: async () => ({ workspacePath: 'C:/ws/radar', workspaceKind: 'auto' }),
  getSettings: async () => ({ chatDetailLevel: 'standard' }),
  saveSettings: async () => ({ ok: true }),
  getModelOptions: async () => ({ defaultModel: 'deepseek-v4-flash', models: ['deepseek-v4-flash'], provider: 'deepseek', supportsImages: {}, compatibleModels: [] }),
  listThinkingLevels: async () => ['low', 'medium'],
  listAgentSkills: async () => ({ skills: [] }),
  setChatModel: async () => ({ ok: true }),
  setChatThinkingLevel: async () => ({ ok: true }),
  setChatTitle: async () => ({ ok: true }),
  queueMutate: async () => ({ ok: true, steering: [], followUp: [] }),
  allocateAutoWorkspace: async () => ({ workspacePath: 'C:/ws/radar' }),
  getPathForFile: () => 'C:/tmp/file',
  agentDataRead: async (_agent, path) => files.has(path) ? { ok: true, content: files.get(path) } : { ok: false, error: 'missing' },
  agentDataWrite: async (_agent, path, content) => { files.set(path, content); return { ok: true }; },
  agentDataSeal: async (_agent, value) => { const ref = 'ref-' + (++sealedCount); sealedValues.set(ref, value); return { ok: true, ref }; },
  agentDataUnseal: async (_agent, ref) => sealedValues.has(ref) ? { ok: true, value: sealedValues.get(ref) } : { ok: false, error: 'missing' },
  agentDataDeleteSealed: async () => ({ ok: true }),
  openAttachmentFile: async () => ({ ok: true, path: 'C:/tmp/x' }),
  listPendingApprovals: async () => [],
  decideApproval: async () => ({ ok: true, status: 'approved' }),
  connectorLocalAction: async () => ({ ok: true, data: { revision: 1 } }),
  connectorGetConfig: async () => ({ ok: true, configured: true, mode: 'live' }),
  connectorSaveConfig: async () => ({ ok: true, configured: true, mode: 'live' }),
  connectorValidateTarget: async () => ({ ok: true }),
  openAgentWithContext: async () => ({ ok: true, sessionId: 'bid-session' }),
  completeText: async () => '',
  on: () => () => {},
};
window.sparkii = sparkii;

const store = new PersonalStore({
  agentDataRead: async (_agent, path) => files.has(path) ? { ok: true, content: files.get(path) } : { ok: false, status: 404, error: 'missing' },
  agentDataWrite: async (_agent, path, content) => { files.set(path, content); return { ok: true }; },
  agentDataSeal: async (_agent, value) => { const ref = 'ref-' + (++sealedCount); sealedValues.set(ref, value); return { ok: true, ref }; },
  agentDataUnseal: async (_agent, ref) => sealedValues.has(ref) ? { ok: true, value: sealedValues.get(ref) } : { ok: false, error: 'missing' },
  agentDataDeleteSealed: async () => ({ ok: true }),
  connectorLocalAction: async () => ({ ok: true, data: { revision: 1 } }),
});
const radarApi = new RadarApi(sparkii, new TenderRadarMockTransport());
const noopActions = {
  newSession() {}, openSession() {}, focusSession() {}, startWorkflow() {}, review() {},
  requestExport() {}, chooseDocument: async () => ({}), readDocumentBytes: async () => ({ error: 'missing' }),
};
const props = {
  agent: { id: 'tender-radar', name: '招标雷达', surfaceType: 'custom' },
  sessionId: null, mode: 'live',
  session: { entries: [], streaming: false, meta: {} },
  actions: noopActions,
};

createRoot(document.getElementById('root')).render(
  <ApprovalInboxProvider api={sparkii}>
    <TenderRadarSurface {...props} radarApi={radarApi} personalStore={store} />
  </ApprovalInboxProvider>,
);
`);

await build({
  entryPoints: [entry], bundle: true, outfile: bundle, platform: 'browser', format: 'esm',
  jsx: 'automatic', loader: { '.css': 'css' }, absWorkingDir: appDir,
  nodePaths: [join(appDir, 'node_modules')], logLevel: 'silent',
  define: { 'process.env.NODE_ENV': '"production"' },
});

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>招标雷达 · 发送键量尺</title><link rel="stylesheet" href="/probe.css"></head><body><div id="root"></div><script type="module" src="/probe.js"></script></body></html>`;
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

// ── 颜色工具：sRGB → 相对亮度 → WCAG 对比度 ────────────────────────────────
const lin = (channel) => { const c = channel / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const luminance = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100; };
const hex = ([r, g, b]) => '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
const parseRgb = (value) => (value.match(/rgba?\(([^)]+)\)/)?.[1] ?? '0,0,0')
  .split(',').slice(0, 3).map((part) => Math.round(Number(part.trim())));

const report = { url, viewport: { width: 1280, height: 800 }, label, themes: {}, console: [], badNetwork: [] };
const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
try {
  for (const theme of ['light', 'dark']) {
    // ① 1 倍像素：交付用的 1280×800 截图。
    const shotPage = await openRadar(browser, url, theme, 1, report);
    const themeResult = { states: {}, shots: [] };
    for (const state of ['disabled', 'enabled']) {
      await fillDraft(shotPage, state);
      const shotName = `${label}-radar-chat-${theme}-${state}-1280x800.png`;
      await shotPage.screenshot({ path: join(evidenceDir, shotName) });
      themeResult.shots.push(shotName);
    }
    await shotPage.close();

    // ② 2 倍像素：量图标像素、计算样式、几何。
    const page = await openRadar(browser, url, theme, 2, report);
    for (const state of ['disabled', 'enabled']) {
      await fillDraft(page, state);
      themeResult.states[state] = await measureState(page, { theme, state, shotName: `${label}-radar-chat-${theme}-${state}-1280x800.png` });
    }

    // 悬停 / 按下：只在启用态量（禁用态不响应 hover）。
    await fillDraft(page, 'enabled');
    const button = page.getByTestId('composer-send');
    const read = () => button.evaluate((el) => ({
      background: getComputedStyle(el).backgroundColor,
      color: getComputedStyle(el).color,
      disabled: el.disabled,
      hovered: el.matches(':hover'),
      pressed: el.matches(':active'),
    }));
    const box = await button.boundingBox();
    themeResult.rest = await read();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(250);
    themeResult.hover = await read();
    await page.mouse.down();
    await page.waitForTimeout(200);
    themeResult.active = await read();
    // 在按钮外松手：否则 mouseup 会真的把这条消息发出去（发送键随即变成“停止”）。
    await page.mouse.move(5, 5);
    await page.mouse.up();
    // 禁用态在悬停时是否变色：同一个指针位置，只把草稿清空。
    await page.getByTestId('composer-input').fill('');
    await page.waitForTimeout(150);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(250);
    themeResult.disabledHover = await read();
    await page.mouse.move(5, 5);
    await page.waitForTimeout(150);

    // 回归面：雷达页面上所有按钮（除发送键）的颜色/透明度，与修复前逐项对比。
    themeResult.buttons = await page.evaluate(() => [...document.querySelectorAll('button')]
      .filter((el) => el.dataset.testid !== 'composer-send')
      .map((el) => {
        const s = getComputedStyle(el);
        return { cls: el.className, label: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 24), color: s.color, opacity: s.opacity, background: s.backgroundColor };
      }));

    report.themes[theme] = themeResult;
    await page.close();
  }
  writeFileSync(join(evidenceDir, `${label}-sendbtn-measure.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser.close();
  await new Promise((done) => server.close(done));
  rmSync(temp, { recursive: true, force: true });
}

/** 打开雷达页、切主题、点开右侧聊天面板，并把鼠标移开（发送键就在“聊天”浮标的角落）。 */
async function openRadar(browser, url, theme, deviceScaleFactor, report) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor });
  page.on('console', (message) => { if (['error', 'warning'].includes(message.type())) report.console.push({ theme, type: message.type(), text: message.text() }); });
  page.on('pageerror', (error) => report.console.push({ theme, type: 'pageerror', text: error.message }));
  page.on('requestfailed', (request) => report.badNetwork.push({ theme, url: request.url(), error: request.failure()?.errorText }));
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.evaluate((mode) => document.documentElement.classList.toggle('dark', mode === 'dark'), theme);
  await page.getByTestId('mock-badge').waitFor();
  // 雷达的对话是右侧面板，默认收起：点“聊天”打开它。
  await page.getByRole('button', { name: '打开聊天' }).click();
  await page.getByTestId('composer-input').waitFor();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(400);
  return page;
}

async function fillDraft(page, state) {
  await page.getByTestId('composer-input').fill(state === 'enabled' ? '帮我看看这条商机的评分' : '');
  await page.mouse.move(5, 5);
  await page.waitForTimeout(250);
}

/** 量一个状态：计算样式 + 从像素里还原的底色/图标色 + 对比度 + 布局几何。 */
async function measureState(page, { state: _state, shotName }) {
  const button = page.getByTestId('composer-send');
  const computed = await button.evaluate((el) => {
    const chain = [];
    let node = el;
    while (node && node !== document.documentElement) {
      const opacity = Number(getComputedStyle(node).opacity);
      if (opacity !== 1) chain.push({ selector: node.className || node.tagName, opacity });
      node = node.parentElement;
    }
    const style = getComputedStyle(el);
    const svg = el.querySelector('svg');
    return {
      disabled: el.disabled,
      ariaLabel: el.getAttribute('aria-label'),
      background: style.backgroundColor,
      color: style.color,
      opacity: style.opacity,
      borderRadius: style.borderRadius,
      width: style.width, height: style.height,
      boxShadow: style.boxShadow,
      border: style.border,
      transition: style.transition,
      iconStroke: svg ? getComputedStyle(svg).stroke : null,
      iconSize: svg ? [svg.getBoundingClientRect().width, svg.getBoundingClientRect().height] : null,
      ancestorOpacityChain: chain,
    };
  });

  // 像素取证：拍两次（正常 / 藏图标），差分出图标像素，剩下的众数色就是底色。
  const withIcon = await button.screenshot();
  await button.evaluate((el) => { el.querySelector('svg').style.visibility = 'hidden'; });
  const withoutIcon = await button.screenshot();
  await button.evaluate((el) => { el.querySelector('svg').style.visibility = ''; });
  const pixels = await page.evaluate(async ({ a, b }) => {
    const load = async (base64) => createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
    const [imgA, imgB] = await Promise.all([load(a), load(b)]);
    const draw = (img) => {
      const canvas = new OffscreenCanvas(img.width, img.height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, img.width, img.height).data;
    };
    const dataA = draw(imgA); const dataB = draw(imgB);
    const icon = []; const bgCounts = new Map();
    for (let i = 0; i < dataA.length; i += 4) {
      const px = [dataA[i], dataA[i + 1], dataA[i + 2]];
      const delta = Math.abs(px[0] - dataB[i]) + Math.abs(px[1] - dataB[i + 1]) + Math.abs(px[2] - dataB[i + 2]);
      if (delta > 24) icon.push(px);
      else { const key = px.join(','); bgCounts.set(key, (bgCounts.get(key) ?? 0) + 1); }
    }
    // 图标色取"离底色最远"的那一簇（描边中心），避开抗锯齿边缘。
    const bg = ([...bgCounts.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? '0,0,0').split(',').map(Number);
    const dist = (p) => Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]);
    const farthest = icon.reduce((best, p) => (dist(p) > dist(best) ? p : best), icon[0] ?? bg);
    const core = icon.filter((p) => dist(p) >= dist(farthest) * 0.85);
    const mean = core.length
      ? core.reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1], acc[2] + p[2]], [0, 0, 0]).map((v) => Math.round(v / core.length))
      : bg;
    return { bg, iconCore: mean, iconPixels: icon.length, sampledPixels: dataA.length / 4, imageWidth: imgA.width };
  }, { a: withIcon.toString('base64'), b: withoutIcon.toString('base64') });

  const geometry = await page.evaluate(() => {
    const rect = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), scrollW: el.scrollWidth, clientW: el.clientWidth, scrollH: el.scrollHeight, clientH: el.clientHeight };
    };
    return {
      card: rect('.ui-composer-card'),
      toolbar: rect('.ui-composer-toolbar'),
      button: rect('.ui-composer-send'),
      panel: rect('#radar-chat-panel'),
      surface: rect('.chat-surface'),
      horizontalOverflow: [...document.querySelectorAll('.ui-composer-card, .ui-composer-toolbar, #radar-chat-panel')]
        .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className),
      bodyOverflow: document.documentElement.scrollWidth > window.innerWidth,
    };
  });

  return {
    screenshot: shotName,
    computed,
    pixels: { ...pixels, bgHex: hex(pixels.bg), iconHex: hex(pixels.iconCore) },
    contrast: contrast(pixels.bg, pixels.iconCore),
    declaredPairContrast: contrast(parseRgb(computed.background), parseRgb(computed.color)),
    geometry,
  };
}
