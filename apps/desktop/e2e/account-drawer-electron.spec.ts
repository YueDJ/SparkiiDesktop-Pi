import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(desktopRoot, '..', '..');
const evidenceDir = process.env.SPARKII_UI_EVIDENCE_DIR || join(repoRoot, '.acceptance-out', 'account-drawer-redesign');
const roots: string[] = [];

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function waitForMainWindow(app: ElectronApplication): Promise<Page> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    for (const candidate of app.windows()) {
      try {
        const ready = await Promise.race([
          candidate.evaluate(() => Boolean((window as unknown as { sparkii?: unknown }).sparkii)),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
        ]);
        if (ready) {
          await candidate.waitForLoadState('domcontentloaded').catch(() => undefined);
          return candidate;
        }
      } catch { /* splash may close */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('app never exposed window.sparkii');
}

async function launchIsolatedApp(root: string) {
  const dataDir = join(root, 'data');
  const userDataDir = join(root, 'user-data');
  const documentsDir = join(root, 'documents');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(join(documentsDir, 'Sparkii', 'workspaces'), { recursive: true });
  const app = await electron.launch({
    args: [`--user-data-dir=${userDataDir}`, '.'],
    cwd: desktopRoot,
    env: {
      ...process.env,
      SPARKII_DATA_DIR: dataDir,
      SPARKII_USER_DATA_DIR: userDataDir,
      SPARKII_E2E_DOCUMENTS_DIR: documentsDir,
      SPARKII_CONTRACT_KNOWLEDGE_DISABLED: '1',
      SPARKII_AUDIT_RETENTION: 'off',
    },
    timeout: 120_000,
  });
  const page = await waitForMainWindow(app);
  await page.waitForLoadState('domcontentloaded').catch(() => undefined);
  await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60_000 }).catch(() => null);
  const dismiss = page.getByRole('button', { name: '先不登录，只用本地 Agent' });
  if (await dismiss.count()) await dismiss.first().click();
  await page.waitForFunction(() => Boolean((window as unknown as { sparkii?: unknown }).sparkii), null, { timeout: 60_000 });
  await expect(page.getByRole('button', { name: '账号' })).toBeVisible({ timeout: 60_000 });
  return { app, page, dataDir };
}

async function resizeWindow(app: ElectronApplication, width: number, height: number) {
  await app.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.isVisible())
      ?? BrowserWindow.getAllWindows().find((x) => !x.isDestroyed());
    if (win) {
      win.setMinimumSize(320, 320);
      win.unmaximize();
      win.setSize(size.width, size.height);
      win.center();
    }
  }, { width, height });
  await new Promise((resolve) => setTimeout(resolve, 400));
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((next) => {
    document.documentElement.classList.toggle('dark', next === 'dark');
  }, theme);
  await page.waitForTimeout(100);
}

async function sendPlatformStatus(app: ElectronApplication, payload: Record<string, unknown>) {
  await app.evaluate(({ BrowserWindow }, status) => {
    const win = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.isVisible())
      ?? BrowserWindow.getAllWindows().find((x) => !x.isDestroyed());
    win?.webContents.send('sparkii:event:platform-status', status);
  }, payload);
}

const LIVE_STATUS = {
  state: 'live',
  managed: true,
  baseUrl: 'http://10.0.0.12:9380',
  displayName: '陈伟',
  email: 'chenwei@yuyuexs.com',
  source: 'platform',
  features: { tenderRadar: true },
  datasets: [],
  firstRun: false,
  remembered: true,
};

const EXPIRED_STATUS = {
  ...LIVE_STATUS,
  state: 'expired',
};

async function drawerMetrics(page: Page) {
  return page.evaluate(() => {
    const one = (sel: string) => document.querySelector(sel) as HTMLElement | null;
    const rectOf = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    };
    const metricsOf = (el: HTMLElement | null) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      return {
        rect: rectOf(el),
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        overflowX: cs.overflowX,
        overflowY: cs.overflowY,
      };
    };
    const drawer = one('.ui-account-drawer');
    const head = one('.ui-account-drawer .ui-drawer-head');
    const body = one('.ui-account-body');
    const ident = one('.ui-account-ident');
    const list = one('.ui-account-list');
    const footer = one('.ui-account-foot');
    const logout = one('[data-testid="platform-logout"]');
    const confirm = one('[data-testid="platform-logout-confirm"]');
    const settingsRow = one('[data-testid="account-settings-row"]');
    const feedbackRow = one('[data-testid="account-feedback-open"]');
    const login = one('.ui-account-ident-acts .ui-btn--primary');
    const relogin = one('.ui-account-ident-acts .ui-btn--ghost');
    const stateBadge = one('[data-testid="platform-identity-state"]');
    const parseColor = (value: string) => {
      const match = value.match(/rgba?\(([^)]+)\)/);
      if (!match) return null;
      const parts = match[1].split(',').map((part) => Number(part.trim()));
      if (parts.length < 3 || parts.some((part) => Number.isNaN(part))) return null;
      return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
    };
    const composite = (fg: { r: number; g: number; b: number; a: number }, bg: { r: number; g: number; b: number; a: number }) => ({
      r: fg.r * fg.a + bg.r * (1 - fg.a),
      g: fg.g * fg.a + bg.g * (1 - fg.a),
      b: fg.b * fg.a + bg.b * (1 - fg.a),
      a: 1,
    });
    const luminance = (c: { r: number; g: number; b: number }) => {
      const channel = (v: number) => {
        const n = v / 255;
        return n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
    };
    const contrastRatio = (fg: { r: number; g: number; b: number }, bg: { r: number; g: number; b: number }) => {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const probe = document.createElement('span');
    probe.style.display = 'none';
    document.body.appendChild(probe);
    const resolve = (raw: string) => {
      probe.style.color = '';
      probe.style.color = raw;
      return getComputedStyle(probe).color;
    };
    const risk = resolve(getComputedStyle(document.documentElement).getPropertyValue('--color-risk').trim());
    const text = resolve(getComputedStyle(document.documentElement).getPropertyValue('--color-text').trim());
    const ok = resolve(getComputedStyle(document.documentElement).getPropertyValue('--color-ok').trim());
    const okInk = resolve(getComputedStyle(document.documentElement).getPropertyValue('--color-okInk').trim());
    const textMuted = resolve(getComputedStyle(document.documentElement).getPropertyValue('--color-textMuted').trim());
    const badge = (() => {
      if (!stateBadge) return null;
      const cs = getComputedStyle(stateBadge);
      const before = getComputedStyle(stateBadge, '::before');
      const drawerCs = drawer ? getComputedStyle(drawer) : null;
      const pageBg = drawerCs ? parseColor(drawerCs.backgroundColor) ?? { r: 255, g: 255, b: 255, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
      const badgeBg = parseColor(cs.backgroundColor) ?? { r: 0, g: 0, b: 0, a: 0 };
      const effectiveBg = badgeBg.a < 1 ? composite(badgeBg, pageBg) : badgeBg;
      const textColor = parseColor(cs.color) ?? { r: 0, g: 0, b: 0, a: 1 };
      return {
        text: stateBadge.textContent ?? '',
        className: stateBadge.className,
        color: cs.color,
        contrast: contrastRatio(textColor, effectiveBg),
        dot: {
          content: before.content,
          width: before.width,
          height: before.height,
          borderRadius: before.borderRadius,
          background: before.backgroundColor,
        },
      };
    })();
    probe.remove();
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      doc: {
        htmlClientWidth: document.documentElement.clientWidth,
        htmlScrollWidth: document.documentElement.scrollWidth,
        bodyClientWidth: document.body.clientWidth,
        bodyScrollWidth: document.body.scrollWidth,
      },
      drawer: metricsOf(drawer),
      head: metricsOf(head),
      body: metricsOf(body),
      ident: metricsOf(ident),
      list: metricsOf(list),
      footer: metricsOf(footer),
      logout: logout ? { rect: rectOf(logout), color: getComputedStyle(logout).color } : null,
      confirm: confirm ? rectOf(confirm) : null,
      login: login ? rectOf(login) : null,
      relogin: relogin ? rectOf(relogin) : null,
      settingsRow: settingsRow ? rectOf(settingsRow) : null,
      feedbackRow: feedbackRow ? rectOf(feedbackRow) : null,
      risk,
      text,
      ok,
      okInk,
      textMuted,
      badge,
      activeText: (document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent || '').replace(/\s+/g, ' ').trim(),
      primaryButtons: Array.from(document.querySelectorAll('.ui-account-drawer .ui-btn--primary')).map((b) => (b.textContent ?? '').trim()),
      drawerText: drawer?.textContent ?? '',
    };
  });
}

function expectInsideViewport(rect: { top: number; bottom: number; left: number; right: number; width: number; height: number }, viewport: { width: number; height: number }, label: string) {
  expect(rect.top, `${label} top`).toBeGreaterThanOrEqual(0);
  expect(rect.bottom, `${label} bottom`).toBeLessThanOrEqual(viewport.height);
  expect(rect.left, `${label} left`).toBeGreaterThanOrEqual(0);
  expect(rect.right, `${label} right`).toBeLessThanOrEqual(viewport.width);
  expect(rect.width, `${label} width`).toBeGreaterThan(0);
  expect(rect.height, `${label} height`).toBeGreaterThan(0);
}

test.beforeEach(() => { test.setTimeout(300_000); });
test.afterEach(() => {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
  }
});

test('real Electron: 账号抽屉 local/live/expired × 多视口 × 浅深色 + 确认态，真实 DOM 度量与键盘交互', async () => {
  mkdirSync(evidenceDir, { recursive: true });
  const root = tempRoot('sparkii-account-electron-');
  const { app, page } = await launchIsolatedApp(root);
  const forbidden = [
    '由平台提供', '由平台托管', '知识与数据由平台管理员', '导出诊断包发给支持',
    '凭据保存在主进程', '未登录。登录后知识库', '模型 · 知识库', '服务地址',
    '管理知识与数据', '退出后知识库与招标雷达需重新登录', '平台身份', '应用设置',
  ];
  try {
    const viewports = [
      { width: 1024, height: 700 },
      { width: 1280, height: 800 },
      { width: 1024, height: 600 },
      { width: 1024, height: 560 },
    ] as const;

    // 1) 未登录（本机）态：无 footer、唯一 primary 登录、地址行「未登录到平台」。
    await resizeWindow(app, 1024, 700);
    await setTheme(page, 'light');
    await page.getByRole('button', { name: '账号' }).click();
    await expect(page.getByRole('dialog', { name: '账号' })).toBeVisible();
    await expect(page.getByTestId('platform-identity-address')).toHaveText('未登录到平台');
    await expect(page.getByTestId('platform-identity-state')).toHaveText('未登录');
    await expect(page.locator('.ui-account-foot')).toHaveCount(0);
    await expect(page.locator('.ui-account-drawer .ui-btn--primary')).toHaveCount(1);
    await expect(page.locator('.ui-account-drawer .ui-btn--primary')).toHaveText('登录');

    for (const { width, height } of viewports) {
      await resizeWindow(app, width, height);
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        const m = await drawerMetrics(page);
        expect(m.viewport.width).toBe(width);
        expect(m.viewport.height).toBe(height);
        expect(m.doc.htmlScrollWidth, 'html no horizontal scroll').toBeLessThanOrEqual(m.doc.htmlClientWidth);
        expect(m.doc.bodyScrollWidth).toBeLessThanOrEqual(m.doc.bodyClientWidth);
        for (const [name, el] of [['drawer', m.drawer], ['body', m.body], ['ident', m.ident], ['list', m.list]] as const) {
          expect(el!.scrollWidth, `${name} no horizontal overflow`).toBeLessThanOrEqual(el!.clientWidth);
        }
        expect(m.drawer!.rect.width, 'drawer width 360').toBeGreaterThanOrEqual(359);
        expect(m.drawer!.rect.width).toBeLessThanOrEqual(361);
        expectInsideViewport(m.drawer!.rect, m.viewport, 'drawer');
        expectInsideViewport(m.login!, m.viewport, 'login button');
        expectInsideViewport(m.settingsRow!, m.viewport, 'settings row');
        expectInsideViewport(m.feedbackRow!, m.viewport, 'feedback row');
        expect(Math.round(m.head!.rect.height), 'header height 56').toBe(56);
        expect(m.badge!.dot.width).toBe('6px');
        expect(m.badge!.dot.height).toBe('6px');
        expect(m.badge!.dot.background).toBe(m.textMuted);
        expect(m.badge!.contrast, `local/${theme} badge contrast >= 4.5`).toBeGreaterThanOrEqual(4.5);
        expect(m.badge!.className).toContain('is-idle');
        expect(m.primaryButtons).toEqual(['登录']);
        expect(m.footer).toBeNull();
        for (const phrase of forbidden) expect(m.drawerText).not.toContain(phrase);
        if (width === 1024 && height === 700) {
          await page.screenshot({ path: join(evidenceDir, `electron-account-local-${width}x${height}-${theme}.png`) });
        }
        if (height === 560 && theme === 'light') {
          await page.screenshot({ path: join(evidenceDir, 'electron-account-local-560-light.png') });
        }
      }
    }

    // 2) 托管 live 态：footer 钉底、退出登录用 --color-risk；多视口/主题不溢出。
    await sendPlatformStatus(app, LIVE_STATUS);
    await expect(page.getByTestId('platform-identity-state')).toHaveText('已连接');
    await expect(page.getByTestId('platform-identity-address')).toHaveText('平台 · 10.0.0.12:9380');
    await expect(page.locator('.ui-account-foot')).toHaveCount(1);
    await expect(page.getByTestId('account-settings-row')).toBeVisible();
    await expect(page.getByTestId('account-feedback-open')).toBeVisible();
    await expect(page.getByTestId('platform-logout')).toBeVisible();

    for (const { width, height } of viewports) {
      await resizeWindow(app, width, height);
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        const m = await drawerMetrics(page);
        expect(m.viewport.width).toBe(width);
        expect(m.viewport.height).toBe(height);
        expect(m.doc.htmlScrollWidth).toBeLessThanOrEqual(m.doc.htmlClientWidth);
        expect(m.doc.bodyScrollWidth).toBeLessThanOrEqual(m.doc.bodyClientWidth);
        for (const [name, el] of [['drawer', m.drawer], ['body', m.body], ['ident', m.ident], ['list', m.list], ['footer', m.footer]] as const) {
          expect(el!.scrollWidth, `${name} no horizontal overflow`).toBeLessThanOrEqual(el!.clientWidth);
        }
        expect(m.drawer!.rect.width).toBeGreaterThanOrEqual(359);
        expect(m.drawer!.rect.width).toBeLessThanOrEqual(361);
        expectInsideViewport(m.drawer!.rect, m.viewport, 'drawer');
        expect(m.footer!.rect.bottom, 'footer inside viewport').toBeLessThanOrEqual(m.viewport.height);
        expectInsideViewport(m.footer!.rect, m.viewport, 'footer');
        expectInsideViewport(m.logout!.rect, m.viewport, 'logout row');
        expectInsideViewport(m.settingsRow!, m.viewport, 'settings row');
        expectInsideViewport(m.feedbackRow!, m.viewport, 'feedback row');
        expect(Math.round(m.head!.rect.height), 'header height 56').toBe(56);
        expect(m.badge!.dot.width).toBe('6px');
        expect(m.badge!.dot.height).toBe('6px');
        expect(m.badge!.dot.background).toBe(m.ok);
        expect(m.badge!.color).toBe(m.okInk);
        expect(m.badge!.contrast, `live/${theme} badge contrast >= 4.5 (got ${m.badge!.contrast})`).toBeGreaterThanOrEqual(4.5);
        expect(m.primaryButtons).toEqual([]);
        expect(m.relogin).toBeNull();
        expect(m.logout!.color, `${theme} logout uses --color-risk`).toBe(m.risk);
        expect(m.logout!.color).not.toBe(m.text);
        for (const phrase of forbidden) expect(m.drawerText).not.toContain(phrase);
        if (width === 1280 && height === 800) {
          await page.screenshot({ path: join(evidenceDir, `electron-account-live-${width}x${height}-${theme}.png`) });
        }
        if (height === 560 && theme === 'light') {
          await page.screenshot({ path: join(evidenceDir, 'electron-account-live-560-light.png') });
        }
      }
    }

    // 3) 确认态：在 1024x700 浅色与深色下测 footer 高度、默认焦点取消、Tab 循环、Esc 回退。
    await resizeWindow(app, 1024, 700);
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme);
      const normal = await drawerMetrics(page);
      await page.getByTestId('platform-logout').click();
      const confirmState = await drawerMetrics(page);
      expect(confirmState.footer!.rect.height, 'confirm footer grows').toBeGreaterThan(normal.footer!.rect.height + 20);
      expect(confirmState.footer!.rect.bottom).toBeLessThanOrEqual(confirmState.viewport.height);
      await expect(page.getByText('确定退出登录？')).toBeVisible();
      await expect(page.getByTestId('platform-logout-note')).toHaveText('知识库与招标雷达需重新登录');
      expectInsideViewport(confirmState.confirm!, confirmState.viewport, 'confirm button');
      expect(confirmState.activeText, 'default focus cancel').toBe('取消');
      await page.screenshot({ path: join(evidenceDir, `electron-account-confirm-1024x700-${theme}.png`) });
      await page.keyboard.press('Tab');
      expect((await drawerMetrics(page)).activeText).toBe('退出登录');
      await page.keyboard.press('Tab');
      expect((await drawerMetrics(page)).activeText).toBe('取消');
      await page.keyboard.press('Escape');
      const afterEsc = await drawerMetrics(page);
      expect(await page.getByRole('dialog', { name: '账号' }).count()).toBe(1);
      expect(afterEsc.activeText).toBe('退出登录');
      await expect(page.getByTestId('platform-logout')).toBeVisible();
      await expect(page.getByText('确定退出登录？')).toHaveCount(0);
    }

    // 4) 已过期态：中性徽标 + 地址行带「连接已过期」+ 身份块 ghost「重新登录」+ footer 仍在。
    await sendPlatformStatus(app, EXPIRED_STATUS);
    await expect(page.getByTestId('platform-identity-state')).toHaveText('已过期');
    await expect(page.getByTestId('platform-identity-address')).toHaveText('平台 · 10.0.0.12:9380（连接已过期）');
    await expect(page.getByRole('button', { name: '重新登录' })).toBeVisible();
    await expect(page.getByTestId('platform-logout')).toBeVisible();
    for (const theme of ['light', 'dark'] as const) {
      await setTheme(page, theme);
      const m = await drawerMetrics(page);
      expect(m.drawer!.scrollWidth).toBeLessThanOrEqual(m.drawer!.clientWidth);
      expect(m.body!.scrollWidth).toBeLessThanOrEqual(m.body!.clientWidth);
      expectInsideViewport(m.relogin!, m.viewport, 'relogin button');
      expectInsideViewport(m.logout!.rect, m.viewport, 'logout row');
      expect(Math.round(m.head!.rect.height), 'header height 56').toBe(56);
      expect(m.badge!.dot.width).toBe('6px');
      expect(m.badge!.dot.height).toBe('6px');
      expect(m.badge!.dot.background).toBe(m.textMuted);
      expect(m.badge!.contrast, `expired/${theme} badge contrast >= 4.5 (got ${m.badge!.contrast})`).toBeGreaterThanOrEqual(4.5);
      expect(m.badge!.className).toContain('is-idle');
      expect(m.relogin!.height).toBeLessThanOrEqual(32);
      expect(m.logout!.color).toBe(m.risk);
      expect(m.primaryButtons).toEqual([]);
      for (const phrase of forbidden) expect(m.drawerText).not.toContain(phrase);
      await page.screenshot({ path: join(evidenceDir, `electron-account-expired-1024x700-${theme}.png`) });
    }

    // 5) 键盘顺序：live/expired 下 DOM 可聚焦元素顺序与设计稿 §6 一致。
    await sendPlatformStatus(app, LIVE_STATUS);
    await expect(page.getByTestId('platform-identity-state')).toHaveText('已连接');
    await page.getByRole('dialog', { name: '账号' }).getByRole('button', { name: '关闭' }).click();
    await page.getByRole('button', { name: '账号' }).click();
    await expect(page.getByRole('dialog', { name: '账号' })).toBeVisible();
    expect((await drawerMetrics(page)).activeText).toBe('关闭');
    const order: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Tab');
      order.push((await drawerMetrics(page)).activeText);
    }
    expect(order).toEqual(['浅色', '深色', '跟随系统', '设置', '反馈问题', '退出登录']);
  } finally {
    await app.close().catch(() => undefined);
  }
});
