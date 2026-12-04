/**
 * 视觉第二轮 · 真应用取景（1440 / 1024 / reduced-motion / 空态）。
 *
 * 与第一轮 app-probe-ticker.mjs 同一个方法（Playwright 启真实 Electron 构建），
 * 这一轮量四件边缘处理：
 *  ① t=0 第一条是否完整可见：把 track 的 animation 临时设为 none（= 位移 0），
 *     量 第一条 left 与 标签格右边 + --ticker-fade 的关系；
 *  ② 渐隐宽度：读 viewport 的计算 mask-image 里两个 stop 的 px；
 *  ③ 标签格是否真的盖住文字：标签不透明底色 + 柔投影的计算值；
 *  ④ 深色下这条带子是否成立：上下边框色/宽、带子底色 vs 画布底色，
 *    并对空态整条做像素采样，证明右侧确实是渐隐到透明而不是硬切。
 *
 * 用法（先 pnpm build:renderer）：
 *   node docs/memory-evidence/radar-ticker-2026-12-04/round2/app-probe-ticker.mjs
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const evidenceDir = fileURLToPath(new URL('.', import.meta.url));
const appDir = fileURLToPath(new URL('../../../../apps/desktop/', import.meta.url));
const require = createRequire(join(appDir, 'package.json'));
const { _electron: electron } = require('@playwright/test');

const report = { rounds: {}, console: [] };

async function openApp({ seedMock }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sparkii-ticker-round2-'));
  if (seedMock) {
    mkdirSync(join(dataDir, 'external-services'), { recursive: true });
    writeFileSync(join(dataDir, 'external-services', 'tender-radar.json'), JSON.stringify({ mode: 'mock', timeoutMs: 30000 }));
  }
  const app = await electron.launch({
    args: ['dist-electron/main/index.js'],
    cwd: appDir,
    env: { ...process.env, SPARKII_DATA_DIR: dataDir, SPARKII_SKIP_LLM: '1' },
  });
  const page = await app.firstWindow();
  page.on('pageerror', (error) => report.console.push(error.message));
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(1440, 900); });
  await page.getByTestId('agent-card-tender-radar').click();
  await page.getByTestId('tender-radar').waitFor({ timeout: 60_000 });
  await page.getByTestId('radar-ticker').waitFor({ timeout: 30_000 });
  await page.mouse.move(8, 500);
  await page.waitForTimeout(1200);
  return { app, page, dataDir };
}

const setTheme = (page, theme) => page.evaluate((mode) => document.documentElement.classList.toggle('dark', mode === 'dark'), theme);

/** 静态几何与样式：ticker / 标签格 / 第一条 / 渐隐 / 边框 / 底色。 */
const read = (page) => page.evaluate(() => {
  const ticker = document.querySelector('.ticker');
  if (!ticker) return null;
  const track = document.querySelector('.ticker-track');
  const run = document.querySelector('.ticker-run');
  const item = document.querySelector('.ticker-run .ticker-item');
  const label = document.querySelector('.ticker-label');
  const viewport = document.querySelector('.ticker-viewport');
  const tickerBox = ticker.getBoundingClientRect();
  const labelBox = label?.getBoundingClientRect();
  const itemBox = item?.getBoundingClientRect();
  const style = getComputedStyle(ticker);
  const labelStyle = label ? getComputedStyle(label) : null;
  const viewportStyle = viewport ? getComputedStyle(viewport) : null;
  const fade = parseFloat(style.getPropertyValue('--ticker-fade')) || 0;
  const matrix = track ? new DOMMatrixReadOnly(getComputedStyle(track).transform) : null;
  return {
    mode: document.querySelector('[data-testid="tender-radar"]')?.getAttribute('data-mode') ?? null,
    height: Math.round(tickerBox.height * 100) / 100,
    empty: ticker.getAttribute('data-empty'),
    paused: ticker.getAttribute('data-paused'),
    reduced: ticker.getAttribute('data-reduced'),
    fade,
    borderTop: `${style.borderTopWidth} ${style.borderTopColor}`,
    borderBottom: `${style.borderBottomWidth} ${style.borderBottomColor}`,
    tickerBg: style.backgroundColor,
    pageBg: getComputedStyle(document.querySelector('.radar-workspace') ?? document.body).backgroundColor,
    labelBg: labelStyle?.backgroundColor ?? null,
    labelShadow: labelStyle?.boxShadow ?? null,
    labelZ: labelStyle?.zIndex ?? null,
    labelRight: labelBox ? Math.round(labelBox.right * 100) / 100 : null,
    firstItemLeft: itemBox ? Math.round(itemBox.left * 100) / 100 : null,
    firstItemLead: labelBox && itemBox ? Math.round((itemBox.left - labelBox.right) * 100) / 100 : null,
    viewportMask: viewportStyle?.maskImage ?? null,
    bandMask: style.maskImage ?? null,
    items: document.querySelectorAll('button.ticker-item').length,
    runs: document.querySelectorAll('.ticker-run').length,
    cloneItems: document.querySelectorAll('.ticker-run[aria-hidden="true"] .ticker-item').length,
    distance: track?.style.getPropertyValue('--ticker-distance') ?? '',
    duration: track?.style.getPropertyValue('--ticker-duration') ?? '',
    animating: track?.getAttribute('data-animating') ?? null,
    playState: track ? (track.getAnimations()[0]?.playState ?? null) : null,
    shift: matrix ? Math.round(matrix.m41 * 100) / 100 : null,
    pager: document.querySelectorAll('.ticker-pager button').length,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    viewportWidth: viewport ? Math.round(viewport.clientWidth) : null,
    runWidth: run ? Math.round(run.getBoundingClientRect().width * 100) / 100 : null,
  };
});

/** t=0：把动画停掉（位移 0）后量第一条的起跑位置，跑完恢复。 */
const measureT0 = (page) => page.evaluate(() => {
  const ticker = document.querySelector('.ticker');
  const track = document.querySelector('.ticker-track');
  const label = document.querySelector('.ticker-label');
  const item = document.querySelector('.ticker-run .ticker-item');
  if (!ticker || !track || !label || !item) return null;
  const previous = track.style.animation;
  track.style.animation = 'none';
  const fade = parseFloat(getComputedStyle(ticker).getPropertyValue('--ticker-fade')) || 0;
  const labelRight = label.getBoundingClientRect().right;
  const itemLeft = item.getBoundingClientRect().left;
  const lead = itemLeft - labelRight;
  track.style.animation = previous;
  return {
    fade,
    labelRight: Math.round(labelRight * 100) / 100,
    firstItemLeft: Math.round(itemLeft * 100) / 100,
    lead: Math.round(lead * 100) / 100,
    required: Math.round((labelRight + fade) * 100) / 100,
    complete: lead + 0.5 >= fade,
  };
});

/** 空态带子的横向像素采样：证明右半段是渐隐到画布色，而不是硬边。 */
async function sampleBand(page) {
  const shot = await page.getByTestId('radar-ticker').screenshot();
  return page.evaluate(async (base64) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const y = Math.max(1, Math.floor(bitmap.height / 2));
    const row = context.getImageData(0, y, bitmap.width, 1).data;
    const at = (fraction) => {
      const x = Math.min(bitmap.width - 1, Math.round((bitmap.width - 1) * fraction));
      return [row[x * 4], row[x * 4 + 1], row[x * 4 + 2]];
    };
    return {
      width: bitmap.width,
      samples: {
        '10%': at(0.1), '25%': at(0.25), '45%': at(0.45), '60%': at(0.6), '75%': at(0.75), '90%': at(0.9), '99%': at(0.99),
      },
    };
  }, shot.toString('base64'));
}

async function drift(page, ms) {
  const a = await read(page);
  await page.waitForTimeout(ms);
  const b = await read(page);
  const distance = Number.parseFloat(b.distance) || 0;
  let delta = a.shift != null && b.shift != null ? b.shift - a.shift : null;
  if (delta != null && distance && delta > distance / 2) delta -= distance;
  return { shiftPerSecond: delta == null ? null : Math.round((delta / (ms / 1000)) * 100) / 100, paused: b.paused, playState: b.playState };
}

try {
  // ① 空态（未配置服务，真实默认路径）：1440 浅/深 + 像素采样。
  {
    const { app, page } = await openApp({ seedMock: false });
    try {
      report.rounds.empty = {};
      for (const theme of ['light', 'dark']) {
        await setTheme(page, theme);
        await page.mouse.move(8, 500);
        await page.waitForTimeout(500);
        const shot = `round2-app-empty-${theme}-1440x900.png`;
        await page.screenshot({ path: join(evidenceDir, shot) });
        report.rounds.empty[theme] = { shot, ...(await read(page)), t0: await measureT0(page), band: await sampleBand(page) };
      }
    } finally { await app.close(); }
  }

  // ② 有资讯：1440 浅/深 → 1024 浅/深 → t=0 → reduced-motion。
  {
    const { app, page } = await openApp({ seedMock: true });
    try {
      report.rounds.full = {};
      for (const theme of ['light', 'dark']) {
        await setTheme(page, theme);
        await page.mouse.move(8, 500);
        await page.waitForTimeout(600);
        const shot = `round2-app-ticker-${theme}-1440x900.png`;
        await page.screenshot({ path: join(evidenceDir, shot) });
        report.rounds.full[`${theme}-1440`] = { shot, ...(await read(page)), drift: await drift(page, 1000), t0: await measureT0(page) };
      }

      await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(1024, 800); });
      for (const theme of ['light', 'dark']) {
        await setTheme(page, theme);
        await page.mouse.move(8, 500);
        await page.waitForTimeout(700);
        const shot = `round2-app-ticker-${theme}-1024x800.png`;
        await page.screenshot({ path: join(evidenceDir, shot) });
        report.rounds.full[`${theme}-1024`] = { shot, ...(await read(page)), t0: await measureT0(page) };
      }

      // reduced-motion：不滚动，静态 + 翻页；t=0 几何在这条路径上同样成立。
      await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(1440, 900); });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await setTheme(page, 'light');
      await page.mouse.move(8, 500);
      await page.waitForTimeout(800);
      const reducedShot = 'round2-app-ticker-reduced-1440x900.png';
      await page.screenshot({ path: join(evidenceDir, reducedShot) });
      report.rounds.reduced = { shot: reducedShot, ...(await read(page)), t0: await measureT0(page) };
      await page.emulateMedia({ reducedMotion: 'no-preference' });

      // 悬停暂停与 8 帧连续帧：视觉改动不该动到滚动本身。
      await setTheme(page, 'light');
      const box = await page.getByTestId('radar-ticker').boundingBox();
      const clip = { x: box.x, y: box.y, width: box.width, height: box.height };
      const frames = [];
      for (let index = 0; index < 8; index += 1) {
        const frame = `round2-app-ticker-light-frame-${String(index + 1).padStart(2, '0')}.png`;
        await page.screenshot({ path: join(evidenceDir, frame), clip });
        frames.push((await read(page)).shift);
        if (index < 7) await page.waitForTimeout(350);
      }
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
      await page.waitForTimeout(350);
      const hoverStart = await read(page);
      await page.waitForTimeout(1000);
      const hoverEnd = await read(page);
      report.rounds.motion = {
        frames,
        hover: { paused: hoverEnd.paused, playState: hoverEnd.playState, shiftDelta: Math.round((hoverEnd.shift - hoverStart.shift) * 100) / 100 },
      };
      await page.mouse.move(8, 500);
      await page.waitForTimeout(300);
      report.rounds.motion.afterHover = await drift(page, 1000);

      report.app = {
        version: require(join(appDir, 'package.json')).version,
        electron: await app.evaluate(() => process.versions.electron),
      };
    } finally { await app.close(); }
  }

  writeFileSync(join(evidenceDir, 'app-probe.json'), JSON.stringify(report, null, 2));
  const brief = Object.fromEntries(
    [...Object.entries(report.rounds.empty ?? {}).map(([key, value]) => [`empty-${key}`, value]),
      ...Object.entries(report.rounds.full ?? {})]
      .map(([key, value]) => [key, {
        height: value.height, fade: value.fade, lead: value.t0?.lead, leadComplete: value.t0?.complete,
        borderTop: value.borderTop, borderBottom: value.borderBottom, tickerBg: value.tickerBg, pageBg: value.pageBg,
        labelBg: value.labelBg, labelShadow: value.labelShadow, reduced: value.reduced, speed: value.drift?.shiftPerSecond ?? null,
        empty: value.empty, pager: value.pager, docOverflow: value.docOverflow,
      }]),
  );
  console.log(JSON.stringify({ brief, reduced: report.rounds.reduced && { animating: report.rounds.reduced.animating, runs: report.rounds.reduced.runs, pager: report.rounds.reduced.pager, t0: report.rounds.reduced.t0 }, motion: report.rounds.motion, emptyBand: report.rounds.empty?.dark?.band, console: report.console }, null, 2));
} catch (error) {
  writeFileSync(join(evidenceDir, 'app-probe.json'), JSON.stringify({ ...report, failure: String(error?.stack ?? error) }, null, 2));
  throw error;
}
