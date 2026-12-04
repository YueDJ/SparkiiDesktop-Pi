/**
 * 真应用取景：启动仓库真实构建（dist-electron/main/index.js + dist/assets），
 * 进 招标雷达 表面，量产业动态 ticker 的高度/元素/动画，并拍整窗截图。
 *
 * 两种数据状态各起一次真实应用：
 *  - 未配置服务（真实默认）：ticker 显示占位、高度仍 44px —— 证明空数据不塌、不推下面；
 *  - 演示数据服务：与 设置 → 外部服务 切到「演示数据」落的是同一个配置文件
 *    （<dataDir>/external-services/tender-radar.json，主进程 ExternalServiceRegistry
 *    写的就是它），启动前种进去，于是有真实资讯在真应用里流动；同时取 8 帧连续截图。
 *
 * 用法（先 pnpm build:renderer && node scripts/build-main.mjs）：
 *   node docs/memory-evidence/radar-ticker-2026-12-04/app-probe-ticker.mjs
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const evidenceDir = fileURLToPath(new URL('.', import.meta.url));
const appDir = fileURLToPath(new URL('../../../apps/desktop/', import.meta.url));
const require = createRequire(join(appDir, 'package.json'));
const { _electron: electron } = require('@playwright/test');

const report = { viewport: { width: 1280, height: 800 }, states: {}, console: [] };

/** 起一次真实应用；seedMock 时按主进程的配置形态写入 mock 服务配置。 */
async function openApp({ seedMock }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sparkii-ticker-probe-'));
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
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(1280, 800); });
  await page.getByTestId('agent-card-tender-radar').click();
  await page.getByTestId('tender-radar').waitFor({ timeout: 60_000 });
  await page.getByTestId('radar-ticker').waitFor({ timeout: 30_000 });
  await page.mouse.move(5, 5);
  await page.waitForTimeout(1200);
  return { app, page, dataDir };
}

const read = (page) => page.evaluate(() => {
  const ticker = document.querySelector('.ticker');
  const track = document.querySelector('.ticker-track');
  const run = document.querySelector('.ticker-run');
  if (!ticker) return null;
  const box = ticker.getBoundingClientRect();
  const matrix = track ? new DOMMatrixReadOnly(getComputedStyle(track).transform) : null;
  const animation = track ? track.getAnimations()[0] : null;
  return {
    mode: document.querySelector('[data-testid="tender-radar"]')?.getAttribute('data-mode') ?? null,
    height: Math.round(box.height * 100) / 100,
    top: Math.round(box.top * 100) / 100,
    contentTop: document.querySelector('.radar-content') ? Math.round(document.querySelector('.radar-content').getBoundingClientRect().top * 100) / 100 : null,
    headingTop: document.querySelector('.radar-heading') ? Math.round(document.querySelector('.radar-heading').getBoundingClientRect().top * 100) / 100 : null,
    text: ticker.textContent,
    empty: ticker.getAttribute('data-empty'),
    paused: ticker.getAttribute('data-paused'),
    runs: document.querySelectorAll('.ticker-run').length,
    items: document.querySelectorAll('button.ticker-item').length,
    cloneItems: document.querySelectorAll('.ticker-run[aria-hidden="true"] .ticker-item').length,
    distance: track?.style.getPropertyValue('--ticker-distance') ?? '',
    duration: track?.style.getPropertyValue('--ticker-duration') ?? '',
    animating: track?.getAttribute('data-animating') ?? null,
    playState: animation?.playState ?? null,
    shift: matrix ? Math.round(matrix.m41 * 100) / 100 : null,
    runWidth: run ? Math.round(run.getBoundingClientRect().width * 100) / 100 : null,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});

const setTheme = (page, theme) => page.evaluate((mode) => document.documentElement.classList.toggle('dark', mode === 'dark'), theme);

async function drift(page, ms) {
  const a = await read(page);
  await page.waitForTimeout(ms);
  const b = await read(page);
  const distance = Number.parseFloat(b?.distance ?? '') || 0;
  let delta = a?.shift != null && b?.shift != null ? b.shift - a.shift : null;
  // 采样窗口跨过接缝时会读到一个 +distance 的跳变，按位移量归一回左侧移动。
  if (delta != null && distance && delta > distance / 2) delta -= distance;
  return {
    shiftPerSecond: delta == null ? null : Math.round((delta / (ms / 1000)) * 100) / 100,
    paused: b?.paused ?? null,
    playState: b?.playState ?? null,
  };
}

try {
  // ① 未配置服务：空数据占位（真实默认路径）。
  {
    const { app, page, dataDir } = await openApp({ seedMock: false });
    try {
      for (const theme of ['light', 'dark']) {
        await setTheme(page, theme);
        await page.mouse.move(5, 5);
        await page.waitForTimeout(500);
        const shot = `app-radar-ticker-empty-${theme}-1280x800.png`;
        await page.screenshot({ path: join(evidenceDir, shot) });
        report.states[`empty-${theme}`] = { shot, ...(await read(page)) };
      }
      report.states.emptyDataDir = dataDir;
    } finally { await app.close(); }
  }

  // ② 演示数据服务：真应用里有资讯在跑。
  {
    const { app, page, dataDir } = await openApp({ seedMock: true });
    try {
      for (const theme of ['light', 'dark']) {
        await setTheme(page, theme);
        await page.mouse.move(5, 5);
        await page.waitForTimeout(600);
        const shot = `app-radar-ticker-${theme}-1280x800.png`;
        await page.screenshot({ path: join(evidenceDir, shot) });
        report.states[theme] = { shot, ...(await read(page)), drift: await drift(page, 1000) };
        // 连续 8 帧：每帧间隔 350ms，轨迹应当单调左移。
        await setTheme(page, theme);
        await page.mouse.move(5, 5);
        await page.waitForTimeout(300);
        const clip = await page.getByTestId('radar-ticker').boundingBox();
        const frames = [];
        for (let index = 0; index < 8; index += 1) {
          const frame = `app-radar-ticker-${theme}-frame-${String(index + 1).padStart(2, '0')}.png`;
          await page.screenshot({ path: join(evidenceDir, frame), clip });
          frames.push({ frame, ...(await read(page)), at: Date.now() });
          if (index < 7) await page.waitForTimeout(350);
        }
        report.states[theme].film = { intervalMs: 350, clip, frames };
        // 6–10 秒的连续采样（10 帧 × 800ms ≈ 8s），覆盖多次循环接缝。
        if (theme === 'light') {
          const longFrames = [];
          for (let index = 0; index < 10; index += 1) {
            const frame = `app-radar-ticker-light-film-${String(index + 1).padStart(2, '0')}.png`;
            await page.screenshot({ path: join(evidenceDir, frame), clip });
            longFrames.push({ frame, shift: (await read(page)).shift, at: Date.now() });
            if (index < 9) await page.waitForTimeout(800);
          }
          report.states[theme].longFilm = { intervalMs: 800, seconds: (longFrames.at(-1).at - longFrames[0].at) / 1000, clip, frames: longFrames };
        }
      }

      // ③ 悬停暂停：指针停在条上 1s，位移应为 0；移开后恢复。
      await setTheme(page, 'light');
      const box = await page.getByTestId('radar-ticker').boundingBox();
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
      await page.waitForTimeout(350);
      const hoverStart = await read(page);
      await page.waitForTimeout(1000);
      const hoverEnd = await read(page);
      report.hoverPause = {
        paused: hoverEnd.paused,
        playState: hoverEnd.playState,
        shiftDelta: hoverStart.shift != null && hoverEnd.shift != null ? Math.round((hoverEnd.shift - hoverStart.shift) * 100) / 100 : null,
      };
      await page.mouse.move(5, 5);
      await page.waitForTimeout(350);
      report.afterHover = await drift(page, 1000);

      // ④ 1024 窄窗不回归：ticker 仍是 44px 单行，整页没有横向溢出。
      await setTheme(page, 'light');
      await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(1024, 800); });
      await page.mouse.move(5, 5);
      await page.waitForTimeout(800);
      await page.screenshot({ path: join(evidenceDir, 'app-radar-ticker-1024x800.png') });
      report.states.narrow1024 = { shot: 'app-radar-ticker-1024x800.png', ...(await read(page)) };

      // ⑤ 另一个智能体（通用对话）：这一改只在 tender-radar surface 内，别家标题不受影响。
      await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setContentSize(1280, 800); });
      await page.mouse.move(5, 5);
      try {
        await page.getByRole('button', { name: 'Sparkii' }).click({ timeout: 5000 });
        await page.getByTestId('agent-card-general').click({ timeout: 5000 });
        await page.waitForTimeout(1800);
        await page.screenshot({ path: join(evidenceDir, 'app-other-agent-general-1280x800.png') });
        report.otherAgent = await page.evaluate(() => ({
          onRadar: Boolean(document.querySelector('[data-testid="tender-radar"]')),
          tenderTopbar: Boolean(document.querySelector('.radar-topbar')),
          chatHead: document.querySelector('.chat-surface-head')?.textContent ?? null,
        }));
      } catch (error) { report.otherAgent = { error: String(error).slice(0, 200) }; }

      report.app = {
        version: require(join(appDir, 'package.json')).version,
        electron: await app.evaluate(() => process.versions.electron),
      };
      report.states.mockDataDir = dataDir;
    } finally { await app.close(); }
  }

  writeFileSync(join(evidenceDir, 'app-probe.json'), JSON.stringify(report, null, 2));
  const brief = Object.fromEntries(Object.entries(report.states).map(([key, value]) => [key, {
    mode: value.mode, height: value.height, items: value.items, cloneItems: value.cloneItems,
    distance: value.distance, duration: value.duration, animating: value.animating,
    shiftPerSecond: value.drift?.shiftPerSecond ?? value.shiftPerSecond ?? null, docOverflow: value.docOverflow,
  }]));
  console.log(JSON.stringify({ states: brief, hoverPause: report.hoverPause, afterHover: report.afterHover, frames: report.states.light?.film?.frames?.map((f) => f.shift), app: report.app }, null, 2));
} catch (error) {
  writeFileSync(join(evidenceDir, 'app-probe.json'), JSON.stringify({ ...report, failure: String(error?.stack ?? error) }, null, 2));
  throw error;
}
