/**
 * Theme close-out evidence harness.
 *
 * Drives the real Electron app (built dist-electron + dist) with a throw-away
 * SPARKII_DATA_DIR, seeds three bid-writing projects, then records:
 *   - 1280x800 and 1024x768
 *   - "follow system" + OS light, and "follow system" + OS dark
 *   - screenshots for workspace / account drawer / settings / command palette
 *   - box, line-wrap, overflow and WCAG contrast measurements (see evidence.json)
 *
 * Run from the repo root after `pnpm --filter @sparkii/desktop build:renderer`
 * and `node apps/desktop/scripts/build-main.mjs`:
 *
 *   node docs/superpowers/reports/shots/2026-12-05-theme-closeout/evidence.mjs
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
const dataDir = process.env.SPARKII_EVIDENCE_DATA_DIR
  ?? mkdtempSync(join(tmpdir(), 'sparkii-theme-closeout-'));

const SIZES = [
  { name: '1280x800', w: 1280, h: 800 },
  { name: '1024x768', w: 1024, h: 768 },
];
const SCHEMES = ['light', 'dark'];

const PROJECTS = [
  ['智慧园区投标文件', '智慧园区投标文件', '深圳智慧园区运营有限公司', 'SZ-YQ-2026-018'],
  ['数据中心扩容投标文件', '数据中心扩容投标文件', '广东粤海数据科技有限公司', 'GD-YH-2026-042'],
  ['智慧园区二期投标文件', '智慧园区二期投标文件', '深圳智慧园区运营有限公司', 'SZ-YQ-2026-019'],
];

const shotName = (kind, size, scheme) => join(here, `${kind}-${size}-${scheme}.png`);

/** Runs inside the page: box / wrap / colour / contrast probe. */
function measureInPage(selectors) {
  const parseColor = (value) => {
    const m = String(value).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const parts = m[1].split(/[,/]/).map((x) => parseFloat(x.trim()));
    return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
  };
  const composite = (top, bottom) => {
    const a = top[3];
    return [top[0] * a + bottom[0] * (1 - a), top[1] * a + bottom[1] * (1 - a), top[2] * a + bottom[2] * (1 - a), 1];
  };
  const effectiveBg = (el) => {
    const layers = [];
    let cur = el;
    while (cur) {
      const parsed = parseColor(getComputedStyle(cur).backgroundColor);
      if (parsed && parsed[3] > 0) {
        layers.push(parsed);
        if (parsed[3] >= 1) break;
      }
      cur = cur.parentElement;
    }
    const opaque = layers.findIndex((layer) => layer[3] >= 1);
    let out = opaque >= 0 ? layers[opaque].slice() : [255, 255, 255, 1];
    for (let i = (opaque >= 0 ? opaque : layers.length) - 1; i >= 0; i--) out = composite(layers[i], out);
    return out;
  };
  const luminance = ([r, g, b]) => {
    const channel = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const contrast = (fg, bg) => {
    const a = luminance(fg);
    const b = luminance(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
  const hex = ([r, g, b]) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
  const lineCount = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
    return new Set(rects.map((r) => Math.round(r.top))).size;
  };
  const box = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const fg = parseColor(cs.color) ?? [0, 0, 0, 1];
    const bg = effectiveBg(el);
    return {
      selector: sel,
      text: (el.textContent ?? '').trim().slice(0, 80),
      width: +r.width.toFixed(1),
      height: +r.height.toFixed(1),
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      overflowX: el.scrollWidth > el.clientWidth + 1,
      lines: lineCount(el),
      whiteSpace: cs.whiteSpace,
      fontSize: cs.fontSize,
      color: hex(fg),
      background: hex(bg),
      contrast: +contrast(fg, bg).toFixed(2),
      hidden: cs.display === 'none' || cs.visibility === 'hidden' || r.width === 0 || r.height === 0,
    };
  };
  const all = (sel) => [...document.querySelectorAll(sel)].map(() => box(sel)).map((m, i) => ({ ...m, index: i }));
  return {
    viewport: { innerWidth, innerHeight },
    themeClass: document.documentElement.className,
    document: {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    },
    boxes: Object.fromEntries(selectors.map((sel) => [sel, box(sel)])),
    lists: {
      '.ui-session-row': all('.ui-session-row'),
      '.bw-proj-item': all('.bw-proj-item'),
    },
  };
}

const SELECTORS = [
  '.home-recent-row', '.home-recent-name', '.home-recent-meta',
  '.ui-rail-sessions', '.ui-session-row', '.ui-session-name', '.ui-topbar-title',
  '.bw-proj-list', '.bw-proj-item', '.bw-proj-meta', '.bw-proj-path', '.bw-proj-updated', '.bw-proj-code',
  '.ui-account-action-sub', '.ui-account-note', '.ui-account-drawer', '.ui-drawer-backdrop', '.ui-seg',
  '.ui-settings-row-desc', '.ui-settings-row-label', '.ui-settings-layout',
  '.ui-palette', '.ui-palette-hint', '.ui-palette-foot',
];

async function seed(page) {
  const existing = await page.evaluate(() => window.sparkii.listChatSessions(undefined, { includeEmpty: true }));
  if (existing.filter((s) => s.profileId === 'bid-writing').length >= PROJECTS.length) {
    return { reused: existing.length };
  }
  const created = [];
  for (const [title, name, client, code] of PROJECTS) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const result = await page.evaluate(async ({ title, name, client, code }) => {
          const api = window.sparkii;
          const bid = await api.createSession({ profileId: 'bid-writing' });
          if (!bid?.sessionId) return { error: 'no session' };
          await api.setChatTitle(bid.sessionId, title);
          const now = Date.now();
          await api.workspaceWrite({
            sessionId: bid.sessionId,
            path: 'project.json',
            content: JSON.stringify({
              id: code, name, client, deadline: '2026-12-20', projectCode: code, template: 'standard',
              status: 'drafting', workspacePath: bid.workspacePath, knowledgeBases: [],
              chapters: [
                { id: 'c1', title: '投标函', status: 'final' },
                { id: 'c2', title: '技术方案', status: 'review' },
                { id: 'c3', title: '商务响应', status: 'draft' },
              ],
              progress: { done: 1, total: 3 }, version: 1, createdAt: now, updatedAt: now,
            }),
          });
          return { ok: true, sessionId: bid.sessionId, workspacePath: bid.workspacePath, title };
        }, { title, name, client, code });
        created.push({ title, ...result });
        break;
      } catch (error) {
        if (attempt === 3) created.push({ title, error: String(error).slice(0, 120) });
        else await page.waitForTimeout(20_000);
      }
    }
    await page.waitForTimeout(18_000);
  }
  return { created };
}

async function resize(app, page, size) {
  await app.evaluate(({ BrowserWindow }, s) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(s.w, s.h);
  }, size);
  await page.waitForTimeout(500);
  const actual = await page.evaluate(() => ({ innerWidth, innerHeight }));
  if (actual.innerWidth !== size.w || actual.innerHeight !== size.h) {
    throw new Error(`resize failed: wanted ${size.w}x${size.h}, got ${actual.innerWidth}x${actual.innerHeight}`);
  }
}

async function reloadWithScheme(page, scheme) {
  await page.evaluate(() => localStorage.setItem('sparkii-theme', 'system'));
  await page.emulateMedia({ colorScheme: scheme });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  return page.evaluate(() => ({
    choice: localStorage.getItem('sparkii-theme'),
    dark: document.documentElement.classList.contains('dark'),
  }));
}

const results = [];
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
  await page.waitForTimeout(6000);
  const seedResult = await seed(page);
  // Empty sessions never reach the home rail (chat-type empties are hidden). Give each
  // seeded bid session one persisted pi message so the real two-line recent row renders.
  const sessionsDir = join(dataDir, 'pi-agent', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const stamp = new Date().toISOString();
  for (const entry of seedResult.created ?? []) {
    if (!entry.sessionId || !entry.workspacePath) continue;
    writeFileSync(join(sessionsDir, `${entry.sessionId}.jsonl`), [
      JSON.stringify({ type: 'session', version: 3, id: entry.sessionId, timestamp: stamp, cwd: entry.workspacePath }),
      JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: stamp, message: { role: 'user', content: entry.title } }),
    ].join('\n') + '\n', 'utf8');
  }
  writeFileSync(join(here, 'seed.json'), JSON.stringify(seedResult, null, 2));
  if (seedResult.created) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(4000);
  }

  for (const size of SIZES) {
    await resize(app, page, size);
    for (const scheme of SCHEMES) {
      const state = await reloadWithScheme(page, scheme);
      const run = { size: size.name, scheme, state, screenshots: [], measurements: {}, notes: {} };

      // Home: the two-line recent-session row (name + meta).
      await page.locator('.home-recent-row').first().waitFor({ timeout: 15_000 });
      run.screenshots.push(shotName('home', size.name, scheme));
      await page.screenshot({ path: shotName('home', size.name, scheme) });
      run.measurements.home = await page.evaluate(measureInPage, SELECTORS);
      run.notes.homeRecentRows = await page.locator('.home-recent-row').count();

      // Bid-writing workspace: rail session history + project-list meta lines.
      await page.getByTestId('agent-nav-bid-writing').click();
      await page.waitForTimeout(3500);
      await page.locator('.bw-proj-item').first().waitFor({ timeout: 15_000 });
      run.screenshots.push(shotName('workspace', size.name, scheme));
      await page.screenshot({ path: shotName('workspace', size.name, scheme) });
      run.measurements.workspace = await page.evaluate(measureInPage, SELECTORS);

      // Follow-system runtime switch: only the OS appearance changes.
      const before = await page.evaluate(() => ({
        choice: localStorage.getItem('sparkii-theme'),
        dark: document.documentElement.classList.contains('dark'),
      }));
      await page.emulateMedia({ colorScheme: scheme === 'dark' ? 'light' : 'dark' });
      await page.waitForTimeout(600);
      const after = await page.evaluate(() => ({
        choice: localStorage.getItem('sparkii-theme'),
        dark: document.documentElement.classList.contains('dark'),
      }));
      run.notes.followSystemSwitch = { before, after };
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(500);

      // Account drawer (overlay + account-action-sub + theme segmented control).
      await page.getByRole('button', { name: '账号' }).click();
      await page.waitForTimeout(700);
      run.screenshots.push(shotName('account-drawer', size.name, scheme));
      await page.screenshot({ path: shotName('account-drawer', size.name, scheme) });
      run.measurements.drawer = await page.evaluate(measureInPage, SELECTORS);
      run.notes.drawerThemeChoiceChecked = await page.evaluate(() => {
        const group = document.querySelector('.ui-seg[aria-label="外观"]') ?? document.querySelector('.ui-seg');
        const checked = group ? [...group.querySelectorAll('[role="radio"]')].find((el) => el.getAttribute('aria-checked') === 'true') : null;
        return checked ? checked.textContent : null;
      });

      // Settings description rows.
      const settingsButton = page.locator('.ui-account-action', { hasText: '设置' }).first();
      if (await settingsButton.count()) {
        await settingsButton.click();
        await page.waitForTimeout(1400);
        const appearance = page.getByRole('button', { name: '外观', exact: true });
        if (await appearance.count()) {
          await appearance.click();
          await page.waitForTimeout(800);
        }
        run.screenshots.push(shotName('settings', size.name, scheme));
        await page.screenshot({ path: shotName('settings', size.name, scheme) });
        run.measurements.settings = await page.evaluate(measureInPage, SELECTORS);
        run.notes.settingsThemeChoiceChecked = await page.evaluate(() => {
          const group = document.querySelector('.ui-seg[aria-label="主题"]');
          const checked = group ? [...group.querySelectorAll('[role="radio"]')].find((el) => el.getAttribute('aria-checked') === 'true') : null;
          return checked ? checked.textContent : null;
        });
      }

      // Command palette overlay.
      await page.keyboard.press('Control+k');
      await page.waitForTimeout(700);
      run.screenshots.push(shotName('palette', size.name, scheme));
      await page.screenshot({ path: shotName('palette', size.name, scheme) });
      run.measurements.palette = await page.evaluate(measureInPage, SELECTORS);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);

      // CSS probes for toast / tooltip / menu surfaces on the current theme.
      await page.evaluate(() => {
        document.querySelectorAll('[data-probe]').forEach((el) => el.remove());
        const toast = document.createElement('div');
        toast.className = 'ui-toast';
        toast.dataset.probe = 'toast';
        toast.style.bottom = '96px';
        toast.textContent = '已复制工作区路径';
        document.body.appendChild(toast);
        const chip = document.createElement('span');
        chip.className = 'ui-update-chip ui-update-chip--available ui-update-chip--action';
        chip.dataset.tip = '有新版本可用';
        chip.dataset.probe = 'tooltip';
        chip.style.position = 'fixed';
        chip.style.top = '180px';
        chip.style.left = '260px';
        chip.textContent = '↑';
        document.body.appendChild(chip);
        const menu = document.createElement('div');
        menu.className = 'ui-menu';
        menu.dataset.probe = 'menu';
        menu.style.position = 'fixed';
        menu.style.top = '240px';
        menu.style.left = '260px';
        menu.textContent = '置顶会话';
        document.body.appendChild(menu);
      });
      // 悬停才显形：tooltip 的伪元素默认 opacity:0，截图必须真的 hover 上去。
      await page.hover('[data-probe="tooltip"]');
      await page.waitForTimeout(400);
      run.measurements.surfaces = await page.evaluate(measureInPage, [
        '[data-probe="toast"]', '[data-probe="tooltip"]', '[data-probe="menu"]',
      ]);
      run.screenshots.push(shotName('surfaces', size.name, scheme));
      await page.screenshot({ path: shotName('surfaces', size.name, scheme) });
      // 单独特写：toast 与 tooltip 各一张，方便直接看描边与接缝。
      const clips = await page.evaluate(() => {
        const rect = (sel) => {
          const r = document.querySelector(sel)?.getBoundingClientRect();
          return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
        };
        return { toast: rect('[data-probe="toast"]'), tooltip: rect('[data-probe="tooltip"]') };
      });
      if (clips.toast) {
        await page.screenshot({
          path: shotName('toast', size.name, scheme),
          clip: { x: Math.max(0, clips.toast.x - 24), y: Math.max(0, clips.toast.y - 24), width: Math.min(clips.toast.width + 48, size.w), height: clips.toast.height + 48 },
        });
      }
      if (clips.tooltip) {
        await page.screenshot({
          path: shotName('tooltip', size.name, scheme),
          clip: { x: Math.max(0, clips.tooltip.x - 40), y: Math.max(0, clips.tooltip.y - 100), width: 320, height: 150 },
        });
      }
      run.screenshots.push(shotName('toast', size.name, scheme), shotName('tooltip', size.name, scheme));
      run.notes.surfacesExtra = await page.evaluate(() => {
        const read = (sel, pseudo) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const cs = getComputedStyle(el, pseudo);
          return {
            background: cs.backgroundColor,
            color: cs.color,
            borderTopWidth: cs.borderTopWidth,
            borderTopColor: cs.borderTopColor,
            borderRightWidth: cs.borderRightWidth,
            borderRightColor: cs.borderRightColor,
            borderBottomWidth: cs.borderBottomWidth,
            borderBottomColor: cs.borderBottomColor,
            borderLeftWidth: cs.borderLeftWidth,
            borderLeftColor: cs.borderLeftColor,
            boxShadow: cs.boxShadow,
          };
        };
        return {
          toast: read('[data-probe="toast"]'),
          tooltipText: read('[data-probe="tooltip"]', '::after'),
          tooltipArrow: read('[data-probe="tooltip"]', '::before'),
          menu: read('[data-probe="menu"]'),
          shellBackground: getComputedStyle(document.querySelector('.ui-shell') ?? document.body).backgroundColor,
        };
      });
      await page.evaluate(() => document.querySelectorAll('[data-probe]').forEach((el) => el.remove()));

      results.push(run);
    }
  }
} finally {
  if (app) await app.close().catch(() => undefined);
  writeFileSync(join(here, 'evidence.json'), JSON.stringify({
    harness: 'Playwright _electron, real dist app, seeded local bid-writing projects',
    sizes: SIZES.map((s) => `${s.w}x${s.h}`),
    schemes: SCHEMES,
    runs: results,
  }, null, 2));
  if (!KEEP) {
    try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

console.log(`wrote ${join(here, 'evidence.json')}`);
