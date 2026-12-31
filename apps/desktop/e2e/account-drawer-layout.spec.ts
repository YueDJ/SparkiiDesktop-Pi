import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(desktopRoot, '..', '..');
const evidenceDir = process.env.SPARKII_UI_EVIDENCE_DIR || join(repoRoot, '.acceptance-out', 'account-drawer-redesign');

let server: ViteDevServer;
let browser: Browser;
let baseUrl = '';

test.beforeAll(async () => {
  test.setTimeout(180_000);
  mkdirSync(evidenceDir, { recursive: true });
  server = await createServer({
    root: desktopRoot,
    logLevel: 'error',
    appType: 'mpa',
    server: { port: 0, host: '127.0.0.1', strictPort: false },
  });
  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  if (!port) throw new Error('vite harness server did not expose a port');
  baseUrl = `http://127.0.0.1:${port}`;
  browser = await chromium.launch();
});

test.afterAll(async () => {
  await browser?.close().catch(() => undefined);
  await server?.close().catch(() => undefined);
});

type DrawerState = 'live' | 'expired' | 'local';

async function openAccountScene(
  page: Page,
  opts: { state: DrawerState; width: number; height: number; theme: 'light' | 'dark'; long?: boolean; open?: boolean },
) {
  await page.setViewportSize({ width: opts.width, height: opts.height });
  const query = `?scene=account-drawer&state=${opts.state}&theme=${opts.theme}${opts.long ? '&long=1' : ''}`;
  await page.goto(`${baseUrl}/e2e/ui-layout-harness.html${query}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('root')?.childElementCount !== 0);
  await page.evaluate((next) => {
    (window as unknown as { setHarnessTheme?: (choice: 'light' | 'dark') => void }).setHarnessTheme?.(next);
  }, opts.theme);
  await page.waitForTimeout(80);
  if (opts.open !== false) {
    await page.getByRole('button', { name: '账号' }).click();
    await expect(page.getByRole('dialog', { name: '账号' })).toBeVisible();
  }
}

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
    const drawerBody = one('.ui-account-drawer .ui-drawer-body');
    const head = one('.ui-account-drawer .ui-drawer-head');
    const body = one('.ui-account-body');
    const ident = one('.ui-account-ident');
    const list = one('.ui-account-list');
    const theme = one('.ui-account-theme');
    const footer = one('.ui-account-foot');
    const logout = one('[data-testid="platform-logout"]');
    const confirm = one('[data-testid="platform-logout-confirm"]');
    const confirmQ = one('.ui-account-confirm-q');
    const confirmWhy = one('.ui-account-confirm-why');
    const login = one('.ui-account-ident-acts .ui-btn--primary');
    const relogin = one('.ui-account-ident-acts .ui-btn--ghost');
    const settingsRow = one('[data-testid="account-settings-row"]');
    const feedbackRow = one('[data-testid="account-feedback-open"]');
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
    const root = document.documentElement;
    const riskRaw = getComputedStyle(root).getPropertyValue('--color-risk').trim();
    const textRaw = getComputedStyle(root).getPropertyValue('--color-text').trim();
    const probe = document.createElement('span');
    probe.style.display = 'none';
    document.body.appendChild(probe);
    const resolve = (value: string) => {
      probe.style.color = '';
      probe.style.color = value;
      return getComputedStyle(probe).color;
    };
    const risk = resolve(riskRaw);
    const text = resolve(textRaw);
    const ok = resolve(getComputedStyle(root).getPropertyValue('--color-ok').trim());
    const okInk = resolve(getComputedStyle(root).getPropertyValue('--color-okInk').trim());
    const textMuted = resolve(getComputedStyle(root).getPropertyValue('--color-textMuted').trim());
    const stateBadgeInfo = (() => {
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
        background: cs.backgroundColor,
        effectiveBackground: `rgb(${Math.round(effectiveBg.r)}, ${Math.round(effectiveBg.g)}, ${Math.round(effectiveBg.b)})`,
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
      drawerBody: metricsOf(drawerBody),
      head: metricsOf(head),
      body: metricsOf(body),
      ident: metricsOf(ident),
      list: metricsOf(list),
      theme: metricsOf(theme),
      footer: metricsOf(footer),
      logout: logout ? { rect: rectOf(logout), color: getComputedStyle(logout).color } : null,
      confirm: confirm ? { rect: rectOf(confirm), color: getComputedStyle(confirm).color } : null,
      confirmQ: confirmQ ? rectOf(confirmQ) : null,
      confirmWhy: confirmWhy ? rectOf(confirmWhy) : null,
      login: login ? rectOf(login) : null,
      relogin: relogin ? rectOf(relogin) : null,
      settingsRow: settingsRow ? rectOf(settingsRow) : null,
      feedbackRow: feedbackRow ? rectOf(feedbackRow) : null,
      risk,
      text,
      ok,
      okInk,
      textMuted,
      badge: stateBadgeInfo,
      activeText: (document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent || '').replace(/\s+/g, ' ').trim(),
      primaryButtons: Array.from(document.querySelectorAll('.ui-account-drawer .ui-btn--primary')).map((b) => (b.textContent ?? '').trim()),
      drawerText: one('.ui-account-drawer')?.textContent ?? '',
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

test('账号抽屉布局矩阵：live/expired/local × 浅深色 × 1024×700 / 1280×800 / 560 高，无横向溢出、footer 钉底', async () => {
  test.setTimeout(180_000);
  const viewports = [
    { width: 1024, height: 700 },
    { width: 1280, height: 800 },
    { width: 1024, height: 560 },
    { width: 1280, height: 560 },
  ] as const;
  const page = await browser.newPage();
  const forbidden = [
    '由平台提供', '由平台托管', '知识与数据由平台管理员', '导出诊断包发给支持',
    '凭据保存在主进程', '未登录。登录后知识库', '模型 · 知识库', '服务地址',
    '管理知识与数据', '退出后知识库与招标雷达需重新登录', '平台身份', '应用设置',
  ];
  try {
    for (const state of ['live', 'expired', 'local'] as const) {
      for (const theme of ['light', 'dark'] as const) {
        await openAccountScene(page, { state, width: viewports[0].width, height: viewports[0].height, theme });
        for (const { width, height } of viewports) {
          await page.setViewportSize({ width, height });
          await page.waitForTimeout(60);
          const m = await drawerMetrics(page);
          expect(m.drawer, 'drawer exists').not.toBeNull();
          expect(m.viewport.width).toBe(width);
          expect(m.viewport.height).toBe(height);
          expect(m.doc.htmlScrollWidth, 'documentElement no horizontal scroll').toBeLessThanOrEqual(m.doc.htmlClientWidth);
          expect(m.doc.bodyScrollWidth, 'body no horizontal scroll').toBeLessThanOrEqual(m.doc.bodyClientWidth);
          for (const [name, el] of [
            ['drawer', m.drawer], ['drawerBody', m.drawerBody], ['body', m.body],
            ['ident', m.ident], ['list', m.list], ['footer', m.footer],
          ] as const) {
            if (!el) continue;
            expect(el.scrollWidth, `${name} no horizontal overflow`).toBeLessThanOrEqual(el.clientWidth);
            expect(el.overflowX, `${name} must not expose horizontal scroll`).not.toBe('auto');
            expect(el.overflowX, `${name} must not expose horizontal scroll`).not.toBe('scroll');
          }
          expect(m.drawer!.rect.width, 'drawer width 360').toBeGreaterThanOrEqual(359);
          expect(m.drawer!.rect.width, 'drawer width 360').toBeLessThanOrEqual(361);
          expectInsideViewport(m.drawer!.rect, m.viewport, 'drawer');
          expectInsideViewport(m.head!.rect, m.viewport, 'drawer header');
          expect(Math.round(m.head!.rect.height), 'account drawer header height 56').toBe(56);
          expect(m.badge, 'state badge exists').not.toBeNull();
          expect(m.badge!.dot.width, 'state badge dot width').toBe('6px');
          expect(m.badge!.dot.height, 'state badge dot height').toBe('6px');
          expect(m.badge!.dot.content, 'state badge dot rendered').not.toBe('none');
          expect(m.badge!.dot.background, 'state badge dot color').toBe(state === 'live' ? m.ok : m.textMuted);
          expect(m.badge!.contrast, `${state}/${theme} badge contrast >= 4.5 (got ${m.badge!.contrast})`).toBeGreaterThanOrEqual(4.5);
          if (state === 'live') expect(m.badge!.color, 'live badge uses --color-okInk').toBe(m.okInk);
          expect(m.body!.overflowY, 'account body is the scroll container').toMatch(/auto|scroll/);

          for (const phrase of forbidden) {
            expect(m.drawerText, `${state}/${theme} 不应出现「${phrase}」`).not.toContain(phrase);
          }
          if (state === 'local') {
            expect(m.footer, 'local state has no footer').toBeNull();
            expect(m.login, 'local login button exists').not.toBeNull();
            expectInsideViewport(m.login!, m.viewport, 'login button');
            expect(m.primaryButtons).toEqual(['登录']);
            expect(m.relogin).toBeNull();
            expect(m.drawerText).toContain('未登录到平台');
            expect(m.drawerText).toContain('本机账号');
          } else {
            expect(m.footer, 'managed state footer exists').not.toBeNull();
            expect(m.logout, 'logout row exists').not.toBeNull();
            expect(m.footer!.rect.bottom, 'footer pinned inside viewport').toBeLessThanOrEqual(height);
            expect(m.footer!.rect.top, 'footer top visible').toBeGreaterThanOrEqual(0);
            expectInsideViewport(m.logout!.rect, m.viewport, 'logout row');
            // footer 永远在视口内，body 矮屏时只滚 body。
            expect(m.footer!.rect.top, 'footer after scrollable body').toBeGreaterThanOrEqual(m.head!.rect.bottom - 1);
            expect(m.primaryButtons, 'managed states have no primary login button').toEqual([]);
            if (state === 'live') {
              expect(m.relogin).toBeNull();
              expect(m.login).toBeNull();
              expect(m.drawerText).toContain('已连接');
              expect(m.drawerText).toContain('平台 · 10.0.0.12:9380');
            } else {
              expect(m.relogin, 'expired has relogin ghost').not.toBeNull();
              expectInsideViewport(m.relogin!, m.viewport, 'relogin button');
              expect(m.drawerText).toContain('已过期');
              expect(m.drawerText).toContain('平台 · 10.0.0.12:9380（连接已过期）');
            }
          }
          if (theme === 'dark') {
            expect(m.risk, 'risk token resolved').not.toBe('');
            expect(m.text, 'text token resolved').not.toBe('');
            if (m.logout) {
              expect(m.logout.color, 'dark logout uses --color-risk').toBe(m.risk);
              expect(m.logout.color, 'dark logout is not primary text color').not.toBe(m.text);
            }
          } else if (m.logout) {
            expect(m.logout.color, 'light logout uses --color-risk').toBe(m.risk);
          }
          const keyShots =
            (width === 1280 && height === 800) ||
            (width === 1024 && height === 560 && state === 'live' && theme === 'light');
          if (keyShots) {
            const name = width === 1024 ? `account-${state}-short-560-${theme}.png` : `account-${state}-${width}x${height}-${theme}.png`;
            await page.screenshot({ path: join(evidenceDir, name) });
          }
        }
      }
    }
  } finally {
    await page.close();
  }
});

test('矮屏只滚 body：560 高 footer 在视口内，更矮时 body 内部滚动且 footer 不动', async () => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  try {
    await openAccountScene(page, { state: 'live', width: 1024, height: 560, theme: 'light' });
    let m = await drawerMetrics(page);
    expect(m.footer!.rect.bottom, 'footer bottom at 560').toBeLessThanOrEqual(560);
    expect(m.footer!.rect.bottom, 'footer pinned near bottom').toBeGreaterThanOrEqual(498);
    expect(m.body!.overflowY).toMatch(/auto|scroll/);
    await page.screenshot({ path: join(evidenceDir, 'account-live-short-560.png') });

    // 更矮时 body 必然溢出：滚 body，header/footer 位置不动。
    await page.setViewportSize({ width: 1024, height: 360 });
    await page.waitForTimeout(100);
    m = await drawerMetrics(page);
    expect(m.body!.scrollHeight, 'body has internal overflow at 360 high').toBeGreaterThan(m.body!.clientHeight);
    const before = { headTop: m.head!.rect.top, footerTop: m.footer!.rect.top, footerBottom: m.footer!.rect.bottom };
    const scroll = await page.evaluate(() => {
      const body = document.querySelector('.ui-account-body') as HTMLElement;
      body.scrollTop = body.scrollHeight;
      const head = document.querySelector('.ui-drawer-head')!.getBoundingClientRect();
      const footer = document.querySelector('.ui-account-foot')!.getBoundingClientRect();
      return {
        scrollTop: body.scrollTop,
        headTop: head.top,
        footerTop: footer.top,
        footerBottom: footer.bottom,
        innerHeight: window.innerHeight,
      };
    });
    expect(scroll.scrollTop).toBeGreaterThan(0);
    expect(scroll.headTop).toBeCloseTo(before.headTop, 1);
    expect(scroll.footerTop).toBeCloseTo(before.footerTop, 1);
    expect(scroll.footerBottom).toBeCloseTo(before.footerBottom, 1);
    expect(scroll.footerBottom).toBeLessThanOrEqual(scroll.innerHeight);
    await expect(page.getByTestId('platform-logout')).toBeInViewport();
  } finally {
    await page.close();
  }
});

test('退出登录两段确认：footer 高度 61→约 102、默认焦点取消、Tab 循环、Esc 回退且不关抽屉、确认后就地变未登录', async () => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  try {
    await openAccountScene(page, { state: 'live', width: 1280, height: 800, theme: 'light' });
    const normal = await drawerMetrics(page);
    expect(normal.footer!.rect.height).toBeGreaterThanOrEqual(58);
    expect(normal.footer!.rect.height).toBeLessThanOrEqual(66);

    await page.getByTestId('platform-logout').click();
    const confirmState = await drawerMetrics(page);
    expect(confirmState.footer!.rect.height, 'confirm footer grows').toBeGreaterThan(normal.footer!.rect.height + 20);
    expect(confirmState.footer!.rect.height).toBeGreaterThanOrEqual(90);
    expect(confirmState.footer!.rect.height).toBeLessThanOrEqual(130);
    expect(confirmState.footer!.rect.bottom).toBeLessThanOrEqual(800);
    expect(confirmState.confirmQ, 'confirm question visible').not.toBeNull();
    expect(confirmState.confirmWhy, 'confirm consequence visible').not.toBeNull();
    expectInsideViewport(confirmState.confirmQ!, confirmState.viewport, 'confirm question');
    expectInsideViewport(confirmState.confirmWhy!, confirmState.viewport, 'confirm consequence');
    expectInsideViewport(confirmState.confirm!.rect, confirmState.viewport, 'confirm button');
    await expect(page.getByText('确定退出登录？')).toBeVisible();
    await expect(page.getByTestId('platform-logout-note')).toHaveText('知识库与招标雷达需重新登录');
    expect(confirmState.activeText, 'default focus on cancel').toBe('取消');
    await expect(page.getByRole('button', { name: '取消' })).toBeVisible();
    await expect(page.getByTestId('platform-logout-confirm')).toBeVisible();
    await page.screenshot({ path: join(evidenceDir, 'account-confirm-light.png') });

    // Tab 在 取消 ⇄ 退出登录 间循环。
    await page.keyboard.press('Tab');
    expect((await drawerMetrics(page)).activeText).toBe('退出登录');
    await page.keyboard.press('Tab');
    expect((await drawerMetrics(page)).activeText).toBe('取消');
    await page.keyboard.press('Shift+Tab');
    expect((await drawerMetrics(page)).activeText).toBe('退出登录');

    // Esc 回退确认，不关闭抽屉，焦点回到第一步「退出登录」。
    await page.keyboard.press('Escape');
    const afterEsc = await drawerMetrics(page);
    expect(await page.getByRole('dialog', { name: '账号' }).count(), 'drawer stays open on Esc').toBe(1);
    expect(afterEsc.confirmQ, 'confirm UI gone').toBeNull();
    expect(afterEsc.activeText, 'focus returns to logout').toBe('退出登录');
    await expect(page.getByTestId('platform-logout')).toBeVisible();
    await expect(page.getByTestId('platform-logout-note')).toHaveCount(0);

    // 再进确认并确认：harness 收到退出调用后就地变未登录视图，footer 消失。
    await page.getByTestId('platform-logout').click();
    await page.getByTestId('platform-logout-confirm').click();
    await expect(page.getByTestId('platform-logout')).toHaveCount(0);
    await expect(page.locator('.ui-account-foot')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '登录' })).toBeVisible();
    await expect(page.getByTestId('platform-identity-address')).toHaveText('未登录到平台');
    await expect(page.getByTestId('platform-identity-state')).toHaveText('未登录');
  } finally {
    await page.close();
  }
});

test('键盘顺序与行形态：关闭 → 外观三档 → 设置 → 反馈问题 → 退出登录；反馈问题在设置下面且非 primary', async () => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  try {
    await openAccountScene(page, { state: 'live', width: 1280, height: 800, theme: 'light' });
    const m = await drawerMetrics(page);
    expect(m.activeText, 'drawer opens focusing close button').toBe('关闭');
    const order: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      await page.keyboard.press('Tab');
      order.push((await drawerMetrics(page)).activeText);
    }
    expect(order).toEqual(['浅色', '深色', '跟随系统', '设置', '反馈问题', '退出登录']);
    expect(m.settingsRow!.height, 'settings row 44px').toBeGreaterThanOrEqual(42);
    expect(m.feedbackRow!.height, 'feedback row same 44px').toBeGreaterThanOrEqual(42);
    expect(m.settingsRow!.height).toBeCloseTo(m.feedbackRow!.height, 0);
    expect(m.theme!.rect.height, 'theme row 48px').toBeGreaterThanOrEqual(46);
    const rowOrder = await page.evaluate(() => {
      const settings = document.querySelector('[data-testid="account-settings-row"]')!;
      const feedback = document.querySelector('[data-testid="account-feedback-open"]')!;
      return {
        following: Boolean(settings.compareDocumentPosition(feedback) & Node.DOCUMENT_POSITION_FOLLOWING),
        feedbackClass: feedback.className,
      };
    });
    expect(rowOrder.following, 'feedback after settings').toBe(true);
    expect(rowOrder.feedbackClass).not.toContain('ui-btn--primary');
    await expect(page.locator('.ui-account-drawer .ui-btn--primary')).toHaveCount(0);

    // 点击行：真关闭抽屉并触发宿主回调。
    await page.getByTestId('account-feedback-open').click();
    await expect(page.getByRole('dialog', { name: '账号' })).toHaveCount(0);
    let clicks = await page.evaluate(() => (window as unknown as { __harnessClicks?: string[] }).__harnessClicks ?? []);
    expect(clicks).toContain('feedback-open');
    await page.getByRole('button', { name: '账号' }).click();
    await page.getByTestId('account-settings-row').click();
    await expect(page.getByRole('dialog', { name: '账号' })).toHaveCount(0);
    clicks = await page.evaluate(() => (window as unknown as { __harnessClicks?: string[] }).__harnessClicks ?? []);
    expect(clicks).toContain('settings-open');
  } finally {
    await page.close();
  }
});

test('长服务地址：地址行只显示 host、过长省略、title 完整 URL、不产生横向滚动', async () => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  try {
    await openAccountScene(page, { state: 'live', width: 1024, height: 700, theme: 'light', long: true });
    const m = await drawerMetrics(page);
    expect(m.doc.htmlScrollWidth).toBeLessThanOrEqual(m.doc.htmlClientWidth);
    expect(m.body!.scrollWidth).toBeLessThanOrEqual(m.body!.clientWidth);
    expect(m.drawer!.scrollWidth).toBeLessThanOrEqual(m.drawer!.clientWidth);
    const addr = await page.evaluate(() => {
      const wrap = document.querySelector('.ui-account-addr') as HTMLElement;
      const txt = document.querySelector('[data-testid="platform-identity-address"]') as HTMLElement;
      return {
        text: txt.textContent ?? '',
        title: wrap.getAttribute('title'),
        clientWidth: txt.clientWidth,
        scrollWidth: txt.scrollWidth,
        overflow: getComputedStyle(txt).overflow,
        textOverflow: getComputedStyle(txt).textOverflow,
        whiteSpace: getComputedStyle(txt).whiteSpace,
      };
    });
    expect(addr.text.startsWith('平台 · very-long-platform-host-')).toBe(true);
    expect(addr.text).not.toContain('http://');
    expect(addr.title).toContain('http://very-long-platform-host-');
    expect(addr.title.endsWith(':9380/api')).toBe(true);
    expect(addr.scrollWidth, 'long host is ellipsized').toBeGreaterThan(addr.clientWidth);
    expect(addr.overflow).toBe('hidden');
    expect(addr.textOverflow).toBe('ellipsis');
    expect(addr.whiteSpace).toBe('nowrap');
  } finally {
    await page.close();
  }
});
