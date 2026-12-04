/**
 * 产业动态 ticker · 组件级真机量尺。
 *
 * 渲染真实的 Ticker 组件与真实的 radar.css / 主题令牌（@sparkii/theme），在真 Chrome 里
 * 量「任务验收线」里 jsdom 量不了的部分：
 *   匀速 ≈50px/s、长文本自动拉长时长、接缝间距 56px、两份跑段等宽、mask 渐隐、
 *   悬停/焦点暂停、点击仍落在原按钮、reduced-motion 不滚动 + 翻页、空数据 44px 占位、
 *   1024 窄窗无横向溢出，以及浅/深两套主题的整窗截图 + 8 帧连续截图。
 *
 * 用法：node docs/memory-evidence/radar-ticker-2026-12-04/ui-probe-ticker.mjs
 */
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const evidenceDir = fileURLToPath(new URL('.', import.meta.url));
const appDir = fileURLToPath(new URL('../../../../apps/desktop/', import.meta.url));
const require = createRequire(join(appDir, 'package.json'));
const { build } = require('esbuild');
const { chromium } = await import(new URL('../../../../apps/desktop/node_modules/@playwright/test/index.mjs', import.meta.url));

const temp = mkdtempSync(join(tmpdir(), 'sparkii-ticker-probe-'));
const entry = join(temp, 'probe.tsx');
const bundle = join(temp, 'probe.js');

writeFileSync(entry, `
import { createRoot } from 'react-dom/client';
import { Ticker } from ${JSON.stringify(join(appDir, 'agents/tender-radar/surface/components/radar-ticker.tsx'))};
import { cssVariables, sparkiiLight, sparkiiDark } from '@sparkii/theme';
import '@sparkii/ui/styles.css';
import ${JSON.stringify(join(appDir, 'src/styles.css'))};
import ${JSON.stringify(join(appDir, 'agents/tender-radar/surface/radar.css'))};

const tokens = document.createElement('style');
tokens.textContent = cssVariables(sparkiiLight) + '\\n' + cssVariables(sparkiiDark, '.dark');
document.head.appendChild(tokens);

// 真实量级的中文标题：30–90 字不等，用来证明「长文本按长度拉长时间」。
const NEWS = [
  ['n1', '政策', '某省住建厅发布 2026 年公共机构直饮水设备集中采购新规，明确校园与医院优先改造'],
  ['n2', '行业', '商用净水滤芯价格连续三周回落'],
  ['n3', '招标', '某集团总部大楼办公饮水系统年度维保服务公开招标，预算 268 万元，含 42 个饮水点位'],
  ['n4', '政策', '国家卫健委就生活饮用水卫生标准配套检测方法公开征求意见'],
  ['n5', '行业', '第三方检测机构报告：写字楼直饮水菌落总数合格率同比提升 3.4 个百分点'],
  ['n6', '招标', '某市教育局 2026 年中小学直饮水设备更新项目中标结果公告'],
  ['n7', '行业', '膜法净水设备在南方高硬度水质场景的更换周期研究'],
  ['n8', '招标', '某三甲医院开水器与净化设备维保服务采购需求公示'],
  ['n9', '政策', '发改委：加快城镇供水管网与二次供水设施改造'],
  ['n10', '行业', '净水行业 2026 年度白皮书：租赁式饮水服务渗透率达 21%'],
  ['n11', '招标', '某高校后勤集团直饮水 BOT 项目资格预审公告'],
  ['n12', '行业', '反渗透膜国产替代进度：家用与商用两条线分化'],
];
const news = NEWS.map(([id, category, title]) => ({ id, category, title, summary: '', url: 'https://example.invalid/' + id, publishedAt: '2026-12-01T00:00:00Z', source: '演示来源' }));
const wanted = new URLSearchParams(location.search).get('news');
const data = wanted === 'empty' ? [] : wanted === 'short' ? news.slice(0, 2) : news;

window.__opened = null;
function Shell() {
  return (
    <div className="tender-radar" style={{ height: '100%' }}>
      <Ticker
        news={data}
        onOpen={(item) => { window.__opened = item.id; }}
        status={{ text: '已同步', tone: 'ok' }}
        badge={<span className="badge purple" data-testid="mock-badge">演示数据</span>}
      />
      <div className="radar-workspace"><div className="radar-content"><h1 className="radar-heading">商机列表</h1><p data-testid="probe-body">下方内容块：ticker 恒定 44px，不推动这一块。</p></div></div>
    </div>
  );
}
createRoot(document.getElementById('root')).render(<Shell />);
`);

await build({
  entryPoints: [entry], bundle: true, outfile: bundle, platform: 'browser', format: 'esm',
  jsx: 'automatic', loader: { '.css': 'css' }, absWorkingDir: appDir,
  nodePaths: [join(appDir, 'node_modules')], logLevel: 'silent',
  define: { 'process.env.NODE_ENV': '"production"' },
});

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>招标雷达 · 产业动态 ticker</title><link rel="stylesheet" href="/probe.css"></head><body style="margin:0"><div id="root" style="height:100vh"></div><script type="module" src="/probe.js"></script></body></html>`;
writeFileSync(join(temp, 'index.html'), html);

const server = createServer((request, response) => {
  if (request.url === '/favicon.ico') { response.writeHead(204); response.end(); return; }
  const name = request.url === '/' || request.url.startsWith('/?') ? 'index.html' : request.url.slice(1).split('?')[0];
  if (!['index.html', 'probe.js', 'probe.css'].includes(name)) { response.writeHead(404); response.end(); return; }
  const type = name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : 'text/html';
  response.writeHead(200, { 'content-type': type });
  response.end(readFileSync(join(temp, name)));
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}/`;

const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await chromium.launch({ executablePath: existsSync(chrome) ? chrome : undefined, headless: true });
const report = { url: base, viewport: { width: 1280, height: 800 }, states: {}, console: [] };

const read = (page) => page.evaluate(() => {
  const ticker = document.querySelector('.ticker');
  const track = document.querySelector('.ticker-track');
  if (!ticker) return null;
  const viewport = document.querySelector('.ticker-viewport');
  const runs = [...document.querySelectorAll('.ticker-run')];
  const firstRun = runs[0];
  const items = firstRun ? [...firstRun.querySelectorAll('.ticker-item')] : [];
  const rects = items.map((item) => item.getBoundingClientRect());
  const tickerBox = ticker.getBoundingClientRect();
  const bodyBox = document.querySelector('[data-testid="probe-body"]')?.getBoundingClientRect();
  const animation = track ? track.getAnimations()[0] : null;
  const trackStyle = track ? getComputedStyle(track) : null;
  const matrix = track ? new DOMMatrixReadOnly(trackStyle.transform) : null;
  return {
    height: Math.round(tickerBox.height * 100) / 100,
    bodyTop: bodyBox ? Math.round(bodyBox.top * 100) / 100 : null,
    label: document.querySelector('.ticker-label')?.textContent,
    labelWidth: Math.round(document.querySelector('.ticker-label')?.getBoundingClientRect().width ?? 0),
    viewportWidth: Math.round(viewport?.clientWidth ?? 0),
    text: ticker.textContent,
    empty: ticker.getAttribute('data-empty'),
    paused: ticker.getAttribute('data-paused'),
    runs: runs.length,
    ariaHiddenRuns: runs.filter((run) => run.getAttribute('aria-hidden') === 'true').length,
    buttons: document.querySelectorAll('button.ticker-item').length,
    spans: document.querySelectorAll('span.ticker-item').length,
    itemGaps: rects.slice(1).map((rect, index) => Math.round((rect.left - rects[index].right) * 100) / 100),
    runWidth: firstRun ? Math.round(firstRun.getBoundingClientRect().width * 100) / 100 : null,
    // 接缝：第一份最后一条的右边缘 → 第二份第一条的左边缘。
    seamGap: runs[1] && rects.length ? Math.round((runs[1].querySelector('.ticker-item').getBoundingClientRect().left - rects[rects.length - 1].right) * 100) / 100 : null,
    distance: track?.style.getPropertyValue('--ticker-distance') ?? '',
    duration: track?.style.getPropertyValue('--ticker-duration') ?? '',
    animating: track?.getAttribute('data-animating') ?? null,
    animationName: trackStyle?.animationName ?? null,
    animationTiming: trackStyle?.animationTimingFunction ?? null,
    animationIterations: trackStyle?.animationIterationCount ?? null,
    playState: animation?.playState ?? null,
    animationCount: track ? track.getAnimations().length : 0,
    maskImage: viewport ? getComputedStyle(viewport).maskImage : null,
    shift: matrix ? Math.round(matrix.m41 * 100) / 100 : null,
    colors: {
      tickerBg: getComputedStyle(ticker).backgroundColor,
      labelColor: document.querySelector('.ticker-label') ? getComputedStyle(document.querySelector('.ticker-label')).color : null,
      itemColor: items[0] ? getComputedStyle(items[0]).color : null,
      catColor: items[0] ? getComputedStyle(items[0].querySelector('.ticker-cat')).color : null,
      border: getComputedStyle(ticker).borderBottomColor,
      tokenSurfaceSubtle: getComputedStyle(document.documentElement).getPropertyValue('--color-surfaceSubtle').trim(),
      tokenTextSecondary: getComputedStyle(document.documentElement).getPropertyValue('--color-textSecondary').trim(),
      tokenTextMuted: getComputedStyle(document.documentElement).getPropertyValue('--color-textMuted').trim(),
      tokenPrimaryText: getComputedStyle(document.documentElement).getPropertyValue('--color-primaryText').trim(),
      tokenBorder: getComputedStyle(document.documentElement).getPropertyValue('--color-border').trim(),
    },
    pager: document.querySelectorAll('.ticker-pager button').length,
    scrollLeft: viewport?.scrollLeft ?? null,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});

async function drift(page, ms) {
  const a = await read(page);
  await page.waitForTimeout(ms);
  const b = await read(page);
  const distance = Number.parseFloat(b.distance) || 0;
  let delta = a.shift != null && b.shift != null ? b.shift - a.shift : null;
  if (delta != null && distance && delta > distance / 2) delta -= distance;
  return { shiftPerSecond: delta == null ? null : Math.round((delta / (ms / 1000)) * 100) / 100, paused: b.paused, playState: b.playState };
}

async function open({ width = 1280, height = 800, query = '', theme = 'light', reduced = false } = {}) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, reducedMotion: reduced ? 'reduce' : 'no-preference' });
  page.on('console', (message) => { if (['error', 'warning'].includes(message.type())) report.console.push({ width, theme, type: message.type(), text: message.text() }); });
  page.on('pageerror', (error) => report.console.push({ width, theme, type: 'pageerror', text: error.message }));
  await page.goto(`${base}${query}`, { waitUntil: 'networkidle' });
  await page.evaluate((mode) => document.documentElement.classList.toggle('dark', mode === 'dark'), theme);
  await page.getByTestId('radar-ticker').waitFor();
  await page.mouse.move(10, 420);
  await page.waitForTimeout(500);
  return page;
}

try {
  for (const theme of ['light', 'dark']) {
    const page = await open({ theme });
    const shot = `round2-probe-ticker-${theme}-1280x800.png`;
    await page.screenshot({ path: join(evidenceDir, shot) });
    const state = { shot, ...(await read(page)), drift: await drift(page, 1000) };
    // 8 帧连续截图（350ms 间隔，约 2.8s），帧内位移应当单调左移。
    const clip = await page.getByTestId('radar-ticker').boundingBox();
    const frames = [];
    for (let index = 0; index < 8; index += 1) {
      const frame = `round2-probe-ticker-${theme}-frame-${String(index + 1).padStart(2, '0')}.png`;
      await page.screenshot({ path: join(evidenceDir, frame), clip });
      frames.push((await read(page)).shift);
      if (index < 7) await page.waitForTimeout(350);
    }
    state.frames = { intervalMs: 350, shifts: frames };

    // 悬停暂停（指针停在条上 1s，位移应为 0）。
    await page.mouse.move(clip.x + clip.width * 0.5, clip.y + clip.height / 2);
    await page.waitForTimeout(300);
    const hoverStart = await read(page);
    await page.waitForTimeout(1000);
    const hoverEnd = await read(page);
    state.hover = { paused: hoverEnd.paused, shiftDelta: Math.round((hoverEnd.shift - hoverStart.shift) * 100) / 100 };
    await page.mouse.move(10, 420);
    await page.waitForTimeout(300);

    // 键盘 focus 暂停（不走鼠标）。
    await page.evaluate(() => document.querySelector('button.ticker-item').focus());
    await page.waitForTimeout(200);
    state.focus = { paused: (await read(page)).paused, activeTag: await page.evaluate(() => document.activeElement?.className) };
    await page.evaluate(() => document.activeElement.blur());
    await page.waitForTimeout(200);
    state.blur = { paused: (await read(page)).paused };

    // 点击仍落在原按钮：滚动的只是视觉层。
    await page.locator('button.ticker-item').first().click({ force: true });
    state.click = await page.evaluate(() => window.__opened);
    report.states[theme] = state;
    await page.close();
  }

  // reduced-motion：不滚动，改静态 + 翻页。
  {
    const page = await open({ theme: 'light', reduced: true });
    const shot = 'round2-probe-ticker-reduced-1280x800.png';
    await page.screenshot({ path: join(evidenceDir, shot) });
    const before = await read(page);
    await page.getByRole('button', { name: '下一条动态' }).click();
    await page.waitForTimeout(200);
    const after = await read(page);
    report.states.reduced = { shot, ...before, afterPage: { scrollLeft: after.scrollLeft }, drift: await drift(page, 600) };
    await page.close();
  }

  // 空数据：仍占 44px，不塌、不推下面。
  for (const theme of ['light', 'dark']) {
    const page = await open({ theme, query: '?news=empty' });
    const shot = `round2-probe-ticker-empty-${theme}-1280x800.png`;
    await page.screenshot({ path: join(evidenceDir, shot) });
    report.states[`empty-${theme}`] = { shot, ...(await read(page)) };
    await page.close();
  }

  // 1024 窄窗：高度仍 44px，整页无横向溢出。
  {
    const page = await open({ width: 1024, theme: 'light' });
    const shot = 'round2-probe-ticker-1024x800.png';
    await page.screenshot({ path: join(evidenceDir, shot) });
    report.states.narrow1024 = { shot, ...(await read(page)), drift: await drift(page, 800) };
    await page.close();
  }

  report.browser = await browser.version();
  writeFileSync(join(evidenceDir, 'probe-ticker.json'), JSON.stringify(report, null, 2));
  const brief = Object.fromEntries(Object.entries(report.states).map(([key, value]) => [key, {
    height: value.height, runs: value.runs, buttons: value.buttons, seamGap: value.seamGap, itemGap: value.itemGaps?.[0],
    distance: value.distance, duration: value.duration, animating: value.animating,
    speed: value.drift?.shiftPerSecond ?? null, paused: value.hover?.paused ?? value.paused ?? null,
    pager: value.pager, docOverflow: value.docOverflow, text: value.text?.slice(0, 24),
  }]));
  console.log(JSON.stringify({ states: brief, console: report.console, browser: report.browser }, null, 2));
} finally {
  await browser.close();
  server.close();
}
