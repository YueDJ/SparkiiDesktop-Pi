/**
 * 真应用复现：在 Electron 里打开 招标雷达 → 对话面板，量发送键。
 *
 * 与 docs/memory-evidence/sendbtn-2026-12-04/ui-probe.mjs 的区别：那份把
 * TenderRadarSurface 挂在普通 Chrome 里（组件级），这份启动的是仓库真实构建
 * （dist-electron/main/index.js + dist/assets），是用户点 start.cmd 时跑的同一条路径。
 *
 * 用法（先 pnpm build:renderer && pnpm build:main）：
 *   node docs/memory-evidence/startup-version-guard-2026-12-02/electron-app-probe.mjs
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const evidenceDir = fileURLToPath(new URL('.', import.meta.url));
const appDir = fileURLToPath(new URL('../../../apps/desktop/', import.meta.url));
const require = createRequire(join(appDir, 'package.json'));
const { _electron: electron } = require('@playwright/test');

const dataDir = mkdtempSync(join(tmpdir(), 'sparkii-app-probe-'));
const app = await electron.launch({
  args: ['dist-electron/main/index.js'],
  cwd: appDir,
  env: { ...process.env, SPARKII_DATA_DIR: dataDir, SPARKII_SKIP_LLM: '1' },
});
const page = await app.firstWindow();
const report = { viewport: { width: 1280, height: 800 }, states: {}, console: [] };
page.on('pageerror', (error) => report.console.push(error.message));

try {
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setContentSize(1280, 800);
  });
  await page.getByTestId('agent-card-tender-radar').click();
  await page.getByTestId('tender-radar').waitFor({ timeout: 60_000 });
  // 1280 宽下雷达对话面板默认收起，点右下角“聊天”打开。
  await page.getByRole('button', { name: '打开聊天' }).click();
  await page.getByTestId('radar-chat').waitFor();
  await page.getByTestId('composer-send').waitFor();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(600);

  for (const theme of ['light', 'dark']) {
    // 应用自己的主题机制就是 html.dark（src/shell/theme.ts 的 applyChoice），
    // 令牌两套都已由 initTheme 写进 <style id="sparkii-theme-tokens">。
    await page.evaluate((mode) => document.documentElement.classList.toggle('dark', mode === 'dark'), theme);
    await page.waitForTimeout(300);
    report.states[theme] = {};
    for (const state of ['empty', 'typed']) {
      await page.getByTestId('composer-input').fill(state === 'typed' ? '帮我看看这条商机的评分' : '');
      await page.mouse.move(5, 5);
      await page.waitForTimeout(300);
      const shot = `app-radar-chat-${theme}-${state}-1280x800.png`;
      await page.screenshot({ path: join(evidenceDir, shot) });
      report.states[theme][state] = { shot, ...(await measure(page, state)) };
    }
    // 本机没有配置招标雷达服务：切到雷达后 mode=mock/unconfigured，disableSendReason
    // 让发送键始终 disabled。为了证明“启用态”的令牌也在真实 DOM 上生效，这里只把
    // DOM 的 disabled 临时摘掉再量（一次性的 CSS 探针，不改 React 状态），拍完复原。
    const button = page.getByTestId('composer-send');
    await button.evaluate((el) => { el.disabled = false; });
    await page.mouse.move(5, 5);
    await page.waitForTimeout(150);
    const probeShot = `app-radar-chat-${theme}-enabled-probe-1280x800.png`;
    await page.screenshot({ path: join(evidenceDir, probeShot) });
    report.states[theme].enabledProbe = { shot: probeShot, ...(await measure(page, 'enabled-probe')) };
    await button.evaluate((el) => { el.disabled = true; });
  }
  await page.evaluate(() => document.documentElement.classList.remove('dark'));

  const pkg = require(join(appDir, 'package.json'));
  report.app = {
    productVersion: pkg.version,
    electron: await app.evaluate(() => process.versions.electron),
    userData: dataDir,
  };
  writeFileSync(join(evidenceDir, 'app-probe.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await app.close();
}

async function measure(page, state) {
  const button = page.getByTestId('composer-send');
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
    const bg = ([...bgCounts.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? '0,0,0').split(',').map(Number);
    const dist = (p) => Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]);
    const farthest = icon.reduce((best, p) => (dist(p) > dist(best) ? p : best), icon[0] ?? bg);
    const core = icon.filter((p) => dist(p) >= dist(farthest) * 0.85);
    const mean = core.length
      ? core.reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1], acc[2] + p[2]], [0, 0, 0]).map((v) => Math.round(v / core.length))
      : bg;
    const lin = (channel) => { const c = channel / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    const luminance = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    const [hi, lo] = [luminance(bg), luminance(mean)].sort((x, y) => y - x);
    return {
      bg: '#' + bg.map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase(),
      icon: '#' + mean.map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase(),
      iconPixels: icon.length,
      contrast: Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100,
    };
  }, { a: withIcon.toString('base64'), b: withoutIcon.toString('base64') });

  const computed = await page.evaluate(async () => {
    const button = document.querySelector('button[data-testid="composer-send"]');
    const style = getComputedStyle(button);
    const svg = button.querySelector('svg');
    const svgStyle = svg ? getComputedStyle(svg) : null;
    const chain = [];
    let node = button;
    while (node && node !== document.querySelector('.tender-radar')?.parentElement) {
      const s = getComputedStyle(node);
      chain.push({
        node: node.id ? `#${node.id}` : node.className ? `.${String(node.className).trim().split(/\s+/).join('.')}` : node.tagName,
        color: s.color,
        opacity: s.opacity,
        filter: s.filter,
      });
      node = node.parentElement;
    }
    const tokens = {};
    for (const name of ['--color-primary', '--color-onPrimary', '--color-disabledBg', '--color-textMuted', '--color-text']) {
      tokens[name] = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    }

    return {
      disabled: button.disabled,
      ariaLabel: button.getAttribute('aria-label'),
      background: style.backgroundColor,
      color: style.color,
      opacity: style.opacity,
      filter: style.filter,
      border: style.border,
      rect: (() => { const r = button.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })(),
      svg: svg ? {
        stroke: svgStyle.stroke,
        fill: svgStyle.fill,
        strokeWidth: svgStyle.strokeWidth,
        color: svgStyle.color,
        rect: (() => { const r = svg.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })(),
      } : null,
      ancestorChain: chain,
      tokens,
      disabledReason: document.querySelector('.ui-composer-disabled')?.textContent ?? null,
    };
  });
  return { state, pixels, ...computed };
}
