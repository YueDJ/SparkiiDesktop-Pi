/**
 * 聊天面板 2b 证据：头部重构 + 上下文切换，真机（Electron + CDP）实测。
 *
 * 量的是 jsdom 量不到的东西：真实布局、真实容器查询、真实断点。
 *   - 卡片宽度规则：容器 ≥900 → 420；否则 workspace 的 96%（不再受 420 上限）
 *   - 头部两行断点按「卡片实际宽度 ≥520」，不是窗口宽度：
 *       窗口 1920 → 卡片 420 → 一行；
 *       窗口 899  → 卡片 638 → 两行；
 *       窗口 400  → 卡片 254 → 一行（96% 档，窄到放不下两行）。
 *     中间那档正说明“断点跟卡片走”：窗口更大反而回到一行。
 *   - 一行 / 两行的元素行数与控件集合（锁 + ⋯ 只在一行；两个开关在两行）
 *   - chip 截断：卡片 420 时长商机标题 ellipsis，title 里有全名
 *   - 切换上下文后消息流里出现界面分隔行（对话没被清空）
 *
 * 跑法（仓库根，先构建）：
 *   pnpm --filter @sparkii/desktop build:renderer
 *   node apps/desktop/scripts/build-main.mjs
 *   node docs/superpowers/reports/shots/2026-12-12-chat-panel-2b/evidence.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const appDir = fileURLToPath(new URL('../../../../../apps/desktop/', import.meta.url));
const require = createRequire(join(appDir, 'package.json'));
const { _electron: electron } = require('@playwright/test');

const KEEP = process.env.SPARKII_EVIDENCE_KEEP === '1';
const dataDir = process.env.SPARKII_EVIDENCE_DATA_DIR ?? mkdtempSync(join(tmpdir(), 'sparkii-chat-head-'));

/** 扫描档位：跨过两行断点（卡片 520）与宽档断点（容器 900）各几档。 */
const SWEEP = [400, 480, 560, 700, 800, 899, 901, 1000, 1100, 1200, 1920];
/** 三档截图：一行（宽屏 420）、两行（中窗 96% → 638）、窄卡片（一行）。 */
const SHOTS = [
  { name: 'one-row', w: 1920, h: 1080 },
  { name: 'two-row', w: 899, h: 900 },
  { name: 'narrow', w: 400, h: 820 },
];

async function resize(app, page, size) {
  await app.evaluate(({ BrowserWindow }, s) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) return;
    win.setMinimumSize(320, 320);
    win.setContentSize(s.w, s.h);
  }, size);
  await page.waitForTimeout(500);
  const actual = await page.evaluate(() => innerWidth);
  if (actual !== size.w) throw new Error(`resize failed: wanted ${size.w}, got ${actual}`);
}

/** Runs in the page: 头部与卡片的几何 + 控件集合。 */
function probe() {
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) };
  };
  const panel = document.querySelector('#radar-chat-panel');
  const workspace = document.querySelector('.radar-workspace');
  // 容器查询量的是 .tender-radar；卡片宽度百分比的基准是 .radar-workspace —— 两个都记。
  const surface = document.querySelector('.tender-radar');
  const head = panel?.querySelector('.chat-panel-head');
  const rows = [...(head?.querySelectorAll('.chat-head-row') ?? [])];
  const rowTops = [...new Set(rows.map((row) => Math.round(row.getBoundingClientRect().top)))];
  const chip = panel?.querySelector('[data-testid="context-chip"]');
  const chipText = chip?.querySelector('.context-chip-text');
  const lock = panel?.querySelector('[data-testid="privacy-lock"]');
  const more = panel?.querySelector('[data-testid="chat-head-more"]');
  const settings = panel?.querySelector('[data-testid="chat-head-settings"]');
  const switches = panel?.querySelectorAll('[data-privacy-switch]') ?? [];
  const divider = panel?.querySelector('[data-testid="chat-context-divider"]');
  const settingsNote = settings?.querySelector('[data-testid="privacy-detail-note"]');
  // 第二行里有没有被横向截断的文字（scrollWidth 超过 clientWidth + 1）；说明文字不许被截。
  // 只读屏用的 .ui-sr-only 天生比自己的盒子宽（1px 裁剪），不算“界面截断文字”。
  const clippedInSettings = [...(settings?.querySelectorAll('*') ?? [])]
    .filter((el) => !String(el.className).includes('ui-sr-only') && el.scrollWidth > el.clientWidth + 1)
    .map((el) => ({ tag: el.tagName.toLowerCase(), cls: el.className, text: (el.textContent ?? '').slice(0, 40) }));
  const describedBy = [...(settings?.querySelectorAll('[data-privacy-switch]') ?? [])].map((el) => el.getAttribute('aria-describedby'));
  const title = panel?.querySelector('.chat-head-main > b');
  return {
    viewport: { w: innerWidth, h: innerHeight },
    containerWidth: surface ? Math.round(surface.getBoundingClientRect().width) : null,
    workspaceWidth: workspace ? Math.round(workspace.getBoundingClientRect().width) : null,
    panel: rect(panel),
    layout: head?.getAttribute('data-layout') ?? null,
    rowCount: rows.length,
    distinctRowTops: rowTops.length,
    rowTops,
    titleY: title ? Math.round(title.getBoundingClientRect().top) : null,
    settingsY: settings ? Math.round(settings.getBoundingClientRect().top) : null,
    chip: chip ? {
      text: chip.textContent,
      title: chip.getAttribute('title'),
      width: Math.round(chip.getBoundingClientRect().width),
      truncated: chipText ? chipText.scrollWidth > chipText.clientWidth : null,
      dataMode: chip.getAttribute('data-mode'),
    } : null,
    lock: lock ? {
      shape: lock.getAttribute('data-shape'),
      label: lock.getAttribute('aria-label'),
      title: lock.getAttribute('title'),
      rect: rect(lock),
      shackle: lock.querySelector('[data-part="shackle"]')?.getAttribute('d'),
      body: lock.querySelector('[data-part="body"]')?.getAttribute('d'),
    } : null,
    more: rect(more),
    switchLabels: [...switches].map((el) => el.getAttribute('aria-label')),
    switchTitles: [...switches].map((el) => el.getAttribute('title')),
    switchDescribedBy: describedBy,
    settingsNote: settingsNote ? { visible: !settingsNote.className.includes('ui-sr-only'), text: settingsNote.textContent, id: settingsNote.id } : null,
    clippedInSettings,
    divider: divider ? { text: divider.textContent, ariaLabel: divider.getAttribute('aria-label'), rect: rect(divider), inList: Boolean(divider.closest('.chat-list')) } : null,
    announcement: panel?.querySelector('[data-testid="privacy-announcement"]')?.textContent ?? null,
    menu: rect(panel?.querySelector('[data-testid="chat-head-menu"]') ?? null),
    chipMenuRect: rect(panel?.querySelector('[data-testid="context-chip-menu"]') ?? null),
    chipMenuItems: [...(panel?.querySelectorAll('[data-testid="context-chip-menu"] [role="menuitemradio"]') ?? [])].map((el) => ({
      mode: el.dataset.mode,
      label: el.querySelector('.context-chip-item-text')?.textContent ?? el.textContent?.trim(),
      disabled: el.hasAttribute('disabled'),
    })),
    focus: {
      testid: document.activeElement?.getAttribute('data-testid') ?? null,
      label: document.activeElement?.getAttribute('aria-label') ?? null,
      privacySwitch: document.activeElement?.getAttribute('data-privacy-switch') ?? null,
      role: document.activeElement?.getAttribute('role') ?? null,
      menuMode: document.activeElement?.getAttribute('data-mode') ?? null,
      pressed: document.activeElement?.getAttribute('aria-pressed') ?? null,
    },
    switches: [...switches].map((el) => ({ label: el.getAttribute('aria-label'), pressed: el.getAttribute('aria-pressed') })),
  };
}

const runs = [];
let app;
try {
  app = await electron.launch({
    args: [`--user-data-dir=${join(dataDir, 'userData')}`, 'dist-electron/main/index.js'],
    cwd: appDir,
    env: { ...process.env, SPARKII_DATA_DIR: dataDir },
    timeout: 120_000,
  });
  const page = await app.firstWindow({ timeout: 120_000 });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(5000);
  const skipLogin = page.getByRole('button', { name: '先不登录，只用本地 Agent' });
  if (await skipLogin.count()) {
    await skipLogin.click();
    await page.waitForTimeout(2500);
  }
  const configured = await page.evaluate(async () => {
    const api = window.sparkii;
    if (typeof api?.connectorSaveConfig !== 'function') return 'no-api';
    const res = await api.connectorSaveConfig('tender-radar', { mode: 'mock' });
    return res?.ok === false ? `error:${JSON.stringify(res.error)}` : 'ok';
  });
  await page.getByTestId('agent-nav-tender-radar').click();
  await page.waitForTimeout(2500);
  await page.locator('.tender-table tbody tr').first().waitFor({ timeout: 30_000 });

  // 面板默认收起：点 FAB 打开（之后一直开着，量的是展开态头部）。
  if ((await page.locator('#radar-chat-panel.chat-open').count()) === 0) {
    await page.getByRole('button', { name: '打开聊天' }).click();
    await page.waitForTimeout(500);
  }

  for (const width of SWEEP) {
    await resize(app, page, { w: width, h: 900 });
    const state = await page.evaluate(probe);
    const cardWidth = state.panel?.w ?? 0;
    const wide = (state.containerWidth ?? 0) >= 900;
    runs.push({
      windowWidth: width,
      viewport: state.viewport,
      containerWidth: state.containerWidth,
      workspaceWidth: state.workspaceWidth,
      cardWidth: state.panel?.w ?? null,
      expectedCardWidth: wide ? 420 : Math.round((state.workspaceWidth ?? 0) * 0.96),
      layout: state.layout,
      rowCount: state.rowCount,
      distinctRowTops: state.distinctRowTops,
      titleY: state.titleY,
      settingsY: state.settingsY,
      lockShape: state.lock?.shape ?? null,
      lockAriaLabel: state.lock?.label ?? null,
      hasMoreButton: Boolean(state.more),
      switchCount: state.switchLabels.length,
      switchTitles: state.switchTitles,
      switchDescribedBy: state.switchDescribedBy,
      settingsNote: state.settingsNote,
      clippedInSettings: state.clippedInSettings,
      checks: {
        cardWidthMatchesRule: Math.abs(cardWidth - (wide ? 420 : Math.round((state.workspaceWidth ?? 0) * 0.96))) <= 1,
        // 两行断点跟着卡片宽度走：卡片 ≥520 两行，否则一行。
        layoutMatchesCardWidth: cardWidth >= 520 ? state.layout === 'two-row' : state.layout === 'one-row',
        rowCountMatchesLayout: cardWidth >= 520 ? state.rowCount === 2 : state.rowCount === 1,
        rowsActuallyStack: cardWidth >= 520 ? (state.settingsY ?? 0) > (state.titleY ?? 0) : state.distinctRowTops === 1,
        controlsMatchLayout: cardWidth >= 520
          ? state.lock === null && state.switchLabels.length === 2
          : state.lock !== null && state.switchLabels.length === 0,
        // 同一功能只留一个入口：两行时第二行就是设置区（无 ⋯），一行时 ⋯ 是唯一入口。
        moreButtonMatchesLayout: cardWidth >= 520 ? state.more === null : state.more !== null,
        // 说明文字不许被截：完整文本要么可见（浮层，换行），要么在 aria-describedby 的隐藏说明里。
        settingsNoteComplete: cardWidth >= 520
          ? Boolean(state.settingsNote) && state.settingsNote.visible === false && state.clippedInSettings.length === 0
          : true,
      },
    });
  }

  // 两档截图 + 头部细节。
  const shots = {};
  for (const shot of SHOTS) {
    await resize(app, page, shot);
    const state = await page.evaluate(probe);
    const expected = shot.name === 'two-row' ? 'two-row' : 'one-row';
    if (state.layout !== expected) throw new Error(`${shot.name} shot landed on ${state.layout} (card ${state.panel?.w})`);
    const file = `${shot.name}-${shot.w}-card${state.panel?.w ?? 0}.png`;
    await page.screenshot({ path: join(here, file) });
    shots[shot.name] = { file, window: shot.w, cardWidth: state.panel?.w, layout: state.layout, rows: state.rowCount };
    if (shot.name === 'one-row') {
      // chip 下拉三项 + 打开时的焦点（第一项禁用时落到「当前列表」）。
      await page.getByTestId('context-chip').click();
      await page.waitForTimeout(300);
      const open = await page.evaluate(probe);
      await page.screenshot({ path: join(here, 'one-row-chip-menu.png') });
      // 键盘：Esc 关闭并把焦点还给 chip。
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      const closed = await page.evaluate(probe);
      shots.oneRowChipMenu = {
        file: 'one-row-chip-menu.png',
        items: open.chipMenuItems,
        focus: open.focus,
        menu: open.chipMenuRect,
        cardWidth: state.panel?.w,
        escapeReturnsFocus: closed.focus.testid === 'context-chip',
        escapeClosedMenu: closed.chipMenuRect === null,
        escapeKeptPanelOpen: Boolean(await page.locator('#radar-chat-panel.chat-open').count()),
      };
    }
    if (shot.name === 'two-row') {
      // 两行布局：点一个开关，播报一次（两行里没有锁，状态由「开/关」小字体现）。
      await page.getByRole('button', { name: '我的商机' }).click();
      await page.waitForTimeout(800);
      const on = await page.evaluate(probe);
      await page.screenshot({ path: join(here, 'two-row-privacy-on.png') });
      shots.twoRowPrivacy = {
        file: 'two-row-privacy-on.png',
        announcement: on.announcement,
        switchLabels: on.switchLabels,
        cardWidth: on.panel?.w,
      };
    }
    if (shot.name === 'narrow') {
      // 窄卡片：点锁 → 隐私明细浮层，焦点落在第一个开关上。
      const openLock = async () => {
        if ((await page.locator('[data-testid="chat-head-menu"]').count()) === 0) {
          await page.getByTestId('privacy-lock').click();
          await page.waitForTimeout(250);
        }
      };
      const setSwitch = async (label, want) => {
        await openLock();
        const button = page.getByRole('button', { name: label });
        if ((await button.getAttribute('aria-pressed')) !== String(want)) {
          await button.click();
          await page.waitForTimeout(900);
        }
      };
      await openLock();
      const open = await page.evaluate(probe);
      await page.screenshot({ path: join(here, 'narrow-privacy-menu.png') });
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      const closed = await page.evaluate(probe);
      shots.narrowLock = {
        file: 'narrow-privacy-menu.png',
        cardWidth: open.panel?.w,
        lockShape: open.lock?.shape,
        lockAriaLabel: open.lock?.label,
        lockTitle: open.lock?.title,
        focusPrivacySwitch: open.focus.privacySwitch,
        menu: open.menu,
        escapeReturnsFocus: closed.focus.testid === 'privacy-lock',
      };

      // 三态锁的三种形状各截一张：两个都关 / 只开商机 / 两个都开。
      const shapes = [];
      for (const state of [
        { name: 'closed', model: false, personal: false },
        { name: 'half', model: true, personal: false },
        { name: 'open', model: true, personal: true },
      ]) {
        await setSwitch('我的商机', state.model);
        await setSwitch('我的补充', state.personal);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(300);
        const shotState = await page.evaluate(probe);
        const file = `lock-${state.name}.png`;
        await page.screenshot({ path: join(here, file) });
        // 锁只有 16px：把锁本身放大 5 倍再单独截一张，形状差异（缺口 / 抬起）才看得清。
        const zoomed = `lock-zoom-${state.name}.png`;
        await page.evaluate(() => {
          const button = document.querySelector('[data-testid="privacy-lock"]');
          if (button) button.style.zoom = '5';
        });
        await page.waitForTimeout(250);
        await page.locator('[data-testid="privacy-lock"]').screenshot({ path: join(here, zoomed) });
        await page.evaluate(() => {
          const button = document.querySelector('[data-testid="privacy-lock"]');
          if (button) button.style.zoom = '';
        });
        await page.waitForTimeout(200);
        shapes.push({
          file,
          zoomedFile: zoomed,
          state: state.name,
          cardWidth: shotState.panel?.w,
          shape: shotState.lock?.shape,
          ariaLabel: shotState.lock?.label,
          title: shotState.lock?.title,
          shackle: shotState.lock?.shackle,
          body: shotState.lock?.body ?? null,
          announcement: shotState.announcement,
        });
      }
      shots.lockShapes = shapes;
    }
  }

  // 长标题下 chip 截断 + 切换上下文后的界面分隔行。
  await resize(app, page, { w: 1920, h: 1080 });
  // 点列表行 = 点面板外 → 面板自己收起（2a 定的行为）；点完再打开，别把“收起了”当 bug。
  await page.locator('.tender-table tbody tr').first().click();
  await page.waitForTimeout(900);
  if ((await page.locator('#radar-chat-panel.chat-open').count()) === 0) {
    await page.getByRole('button', { name: '打开聊天' }).click();
    await page.waitForTimeout(500);
  }
  const detail = await page.evaluate(probe);
  await page.getByTestId('context-chip').click();
  await page.waitForTimeout(250);
  const chipItems = await page.evaluate(probe);
  await page.locator('[data-testid="context-chip-menu"] [role="menuitemradio"]').filter({ hasText: '不带上下文' }).click();
  await page.waitForTimeout(500);
  const switched = await page.evaluate(probe);
  const dividerShot = 'one-row-context-divider.png';
  await page.screenshot({ path: join(here, dividerShot) });
  runs.push({
    providerConfig: configured,
    shots,
    detailChip: {
      window: 1920,
      cardWidth: detail.panel?.w,
      chip: detail.chip,
      itemsWhileTender: chipItems.chipMenuItems,
      afterSwitchToNone: switched.chip,
      divider: switched.divider,
      dividerShot,
    },
  });
} finally {
  if (app) await app.close().catch(() => undefined);
  mkdirSync(here, { recursive: true });
  writeFileSync(join(here, 'evidence.json'), JSON.stringify({
    harness: 'Playwright _electron, real built app, tender-radar connector in mock mode',
    sweep: SWEEP,
    runs,
  }, null, 2));
  if (!KEEP) {
    try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

console.log(`wrote ${join(here, 'evidence.json')}`);
