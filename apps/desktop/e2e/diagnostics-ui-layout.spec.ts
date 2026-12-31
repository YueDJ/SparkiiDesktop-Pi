import { test, expect, chromium, type Browser, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(desktopRoot, '..', '..');
const evidenceDir = process.env.SPARKII_UI_EVIDENCE_DIR || join(repoRoot, '.acceptance-out', 'ui-fix-0-2-6');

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

async function openScene(page: Page, scene: string, width: number, height: number, theme: 'light' | 'dark') {
  await page.setViewportSize({ width, height });
  await page.goto(`${baseUrl}/e2e/ui-layout-harness.html?scene=${scene}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.getElementById('root')?.childElementCount !== 0);
  await page.evaluate((next) => {
    (window as unknown as { setHarnessTheme?: (choice: 'light' | 'dark') => void }).setHarnessTheme?.(next);
  }, theme);
  await page.waitForTimeout(100);
}

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
}

interface ElementMetrics {
  rect: Box;
  clientWidth: number;
  scrollWidth: number;
  clientHeight: number;
  scrollHeight: number;
  overflowX: string;
  overflowY: string;
}

async function dialogMetrics(page: Page) {
  return page.evaluate(() => {
    const one = (sel: string) => document.querySelector(sel) as HTMLElement | null;
    const rectOf = (el: HTMLElement): Box => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    };
    const metricsOf = (el: HTMLElement | null): ElementMetrics | null => {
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
    const modal = one('.ui-modal');
    const body = one('.ui-modal-body');
    const dialog = one('[data-testid="diagnostics-export-dialog"]');
    const scroll = one('[data-testid="diagnostics-dialog-scroll"]');
    const actions = one('[data-testid="diagnostics-dialog-actions"]');
    const close = one('.ui-modal .ui-dismiss');
    const picker = one('[data-testid="diagnostics-session-picker"]');
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const footerButtons = actions
      ? Array.from(actions.querySelectorAll('button')).map((b) => ({ text: b.textContent ?? '', rect: rectOf(b), disabled: b.disabled }))
      : [];
    return {
      viewport,
      doc: {
        htmlClientWidth: document.documentElement.clientWidth,
        htmlScrollWidth: document.documentElement.scrollWidth,
        bodyClientWidth: document.body.clientWidth,
        bodyScrollWidth: document.body.scrollWidth,
      },
      modal: metricsOf(modal),
      body: metricsOf(body),
      dialog: metricsOf(dialog),
      scroll: metricsOf(scroll),
      actions: metricsOf(actions),
      picker: metricsOf(picker),
      close: close ? rectOf(close) : null,
      footerButtons,
    };
  });
}

function expectInsideViewport(rect: Box, viewport: { width: number; height: number }, label: string) {
  expect(rect.top, `${label} top`).toBeGreaterThanOrEqual(0);
  expect(rect.bottom, `${label} bottom`).toBeLessThanOrEqual(viewport.height);
  expect(rect.left, `${label} left`).toBeGreaterThanOrEqual(0);
  expect(rect.right, `${label} right`).toBeLessThanOrEqual(viewport.width);
  expect(rect.width, `${label} width`).toBeGreaterThan(0);
  expect(rect.height, `${label} height`).toBeGreaterThan(0);
}

async function expectDialogLayout(page: Page, opts: { withPicker: boolean }) {
  const m = await dialogMetrics(page);
  expect(m.modal, 'modal exists').not.toBeNull();
  expect(m.dialog, 'dialog exists').not.toBeNull();
  expect(m.doc.htmlScrollWidth, 'documentElement no horizontal scroll').toBeLessThanOrEqual(m.doc.htmlClientWidth);
  expect(m.doc.bodyScrollWidth, 'body no horizontal scroll').toBeLessThanOrEqual(m.doc.bodyClientWidth);
  for (const [name, el] of [
    ['modal', m.modal],
    ['body', m.body],
    ['dialog', m.dialog],
    ['scroll', m.scroll],
    ['actions', m.actions],
  ] as const) {
    if (!el) continue;
    expect(el.scrollWidth, `${name} scrollWidth <= clientWidth`).toBeLessThanOrEqual(el.clientWidth);
    expect(el.overflowX, `${name} must not expose horizontal scrollbar`).not.toBe('auto');
    expect(el.overflowX, `${name} must not expose horizontal scrollbar`).not.toBe('scroll');
  }
  expectInsideViewport(m.modal!.rect, m.viewport, 'modal');
  expectInsideViewport(m.actions!.rect, m.viewport, 'dialog footer');
  expectInsideViewport(m.close!, m.viewport, 'close button');
  for (const button of m.footerButtons) {
    expectInsideViewport(button.rect, m.viewport, `footer button ${button.text}`);
  }
  if (opts.withPicker) {
    expect(m.picker, 'session picker exists').not.toBeNull();
    expect(m.picker!.overflowY, 'session picker overflowY').toMatch(/auto|scroll/);
    expect(m.picker!.scrollHeight, 'session picker has internal overflow').toBeGreaterThan(m.picker!.clientHeight);
    const pickerScroll = await page.evaluate(() => {
      const picker = document.querySelector('[data-testid="diagnostics-session-picker"]') as HTMLElement;
      picker.scrollTop = picker.scrollHeight;
      const options = picker.querySelectorAll('[data-testid="diagnostics-session-option"]');
      const last = options[options.length - 1] as HTMLElement;
      const pRect = picker.getBoundingClientRect();
      const lastRect = last.getBoundingClientRect();
      return {
        scrollTop: picker.scrollTop,
        maxScroll: picker.scrollHeight - picker.clientHeight,
        lastVisible: lastRect.bottom <= pRect.bottom + 1 && lastRect.top >= pRect.top - 1,
        lastText: last.textContent ?? '',
      };
    });
    expect(pickerScroll.maxScroll, 'session picker max scroll').toBeGreaterThan(0);
    expect(pickerScroll.scrollTop, 'session picker scrollTop moves').toBeGreaterThan(0);
    expect(pickerScroll.lastVisible, `last session option visible after scroll (${pickerScroll.lastText})`).toBe(true);
  }
  return m;
}

test('diagnostics dialog layout matrix: 4 viewports x light/dark, 20 sessions, 5 selected, no horizontal overflow, footer + close clickable', async () => {
  test.setTimeout(180_000);
  const viewports = [
    { width: 1024, height: 700 },
    { width: 1280, height: 800 },
    { width: 1366, height: 768 },
    { width: 1920, height: 1080 },
  ] as const;
  const page = await browser.newPage();
  try {
    for (const { width, height } of viewports) {
      for (const theme of ['light', 'dark'] as const) {
        await openScene(page, 'dialog-config', width, height, theme);
        await expect(page.getByTestId('diagnostics-export-dialog')).toBeVisible();
        await page.getByTestId('diagnostics-include-sessions').check();
        await expect(page.getByTestId('diagnostics-session-picker')).toBeVisible();
        const options = page.locator('[data-testid="diagnostics-session-option"] input');
        expect(await options.count(), '20 sessions offered').toBe(20);
        for (let i = 0; i < 5; i += 1) await options.nth(i).check();
        await expect(page.getByText('最多选择 5 个会话')).toBeVisible();
        await expectDialogLayout(page, { withPicker: true });
        await page.screenshot({ path: join(evidenceDir, `dialog-sessions-${width}x${height}-${theme}.png`) });

        // Bottom action is in viewport and actually clickable; preview state still stays bounded.
        const footer = page.getByTestId('diagnostics-dialog-actions');
        await footer.getByRole('button', { name: '预览' }).click();
        await expect(page.getByTestId('diagnostics-preview')).toBeVisible();
        await expectDialogLayout(page, { withPicker: true });
        if (width === 1024 && height === 700) {
          await page.screenshot({ path: join(evidenceDir, `dialog-preview-${width}x${height}-${theme}.png`) });
        }

        // Header close button is in viewport and actually clickable.
        const closeButton = page.locator('.ui-modal .ui-dismiss');
        await expect(closeButton).toBeInViewport();
        await closeButton.click();
        await expect(page.getByTestId('diagnostics-export-dialog')).toHaveCount(0);
      }
    }
  } finally {
    await page.close();
  }
});

test('diagnostics dialog long failure and long result states stay inside viewport with clickable footer', async () => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  try {
    for (const theme of ['light', 'dark'] as const) {
      await openScene(page, 'dialog-failure-long', 1024, 700, theme);
      const dialog = page.getByTestId('diagnostics-export-dialog');
      await expect(dialog).toBeVisible();
      await page.getByTestId('diagnostics-dialog-actions').getByRole('button', { name: '导出诊断包' }).click();
      const failure = page.getByTestId('diagnostics-export-error');
      await expect(failure).toBeVisible();
      await expect(failure).toContainText('DIAG_UNBROKEN_CODE_');
      await expect(failure).toContainText('超长无断点错误信息');
      const failureMetrics = await expectDialogLayout(page, { withPicker: false });
      expect(failureMetrics.scroll!.scrollHeight, 'long failure is inside internal scroll area').toBeGreaterThanOrEqual(failureMetrics.scroll!.clientHeight);
      await page.screenshot({ path: join(evidenceDir, `dialog-failure-long-1024x700-${theme}.png`) });
      await page.getByTestId('diagnostics-dialog-actions').getByRole('button', { name: '取消' }).click();
      await expect(dialog).toHaveCount(0);

      await openScene(page, 'dialog-result-long', 1024, 700, theme);
      await expect(dialog).toBeVisible();
      await page.getByTestId('diagnostics-dialog-actions').getByRole('button', { name: '导出诊断包' }).click();
      const result = page.getByTestId('diagnostics-export-result');
      await expect(result).toBeVisible();
      await expect(result).toContainText('very-long-folder-name');
      await expect(result).toContainText('b'.repeat(120));
      const resultMetrics = await expectDialogLayout(page, { withPicker: false });
      expect(resultMetrics.scroll!.scrollWidth, 'long result path wraps without overflow').toBeLessThanOrEqual(resultMetrics.scroll!.clientWidth);
      await page.screenshot({ path: join(evidenceDir, `dialog-result-long-1024x700-${theme}.png`) });
      await page.getByTestId('diagnostics-dialog-actions').getByRole('button', { name: '再导一份' }).click();
      await expect(page.getByTestId('diagnostics-include-sessions')).toBeVisible();
      await page.locator('.ui-modal .ui-dismiss').click();
      await expect(dialog).toHaveCount(0);
    }
  } finally {
    await page.close();
  }
});

test('ErrorNotice long message keeps readable width, scrolls internally, and all actions stay clickable', async () => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  try {
    for (const theme of ['light', 'dark'] as const) {
      await openScene(page, 'error-notice', 1024, 700, theme);
      const notice = page.getByTestId('error-notice');
      await expect(notice).toBeVisible();
      const m = await notice.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const message = el.querySelector('.ui-error-notice-message') as HTMLElement;
        const messageCs = getComputedStyle(message);
        const buttons = Array.from(el.querySelectorAll('button')).map((b) => {
          const r = b.getBoundingClientRect();
          return { text: b.textContent ?? '', top: r.top, bottom: r.bottom, left: r.left, right: r.right };
        });
        return {
          rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          overflowY: cs.overflowY,
          messageOverflowY: messageCs.overflowY,
          messageScrollHeight: message.scrollHeight,
          messageClientHeight: message.clientHeight,
          color: cs.color,
          buttons,
          vw: window.innerWidth,
          vh: window.innerHeight,
        };
      });
      expect(m.scrollWidth, 'notice no horizontal overflow').toBeLessThanOrEqual(m.clientWidth);
      expect(m.rect.left).toBeGreaterThanOrEqual(0);
      expect(m.rect.right).toBeLessThanOrEqual(m.vw);
      expect(m.rect.top).toBeGreaterThanOrEqual(0);
      expect(m.rect.bottom).toBeLessThanOrEqual(m.vh);
      expect(m.messageOverflowY, 'long message scrolls inside bounded area').toMatch(/auto|scroll/);
      expect(m.messageScrollHeight, 'long message is bounded and scrollable').toBeGreaterThan(m.messageClientHeight);
      for (const button of m.buttons) {
        expect(button.top, `${button.text} top`).toBeGreaterThanOrEqual(0);
        expect(button.bottom, `${button.text} bottom`).toBeLessThanOrEqual(m.vh);
        expect(button.left, `${button.text} left`).toBeGreaterThanOrEqual(0);
        expect(button.right, `${button.text} right`).toBeLessThanOrEqual(m.vw);
      }
      for (const name of ['重试', '导出诊断包', '查看通知', '关闭']) {
        await notice.getByRole('button', { name, exact: true }).click();
      }
      const clicks = await page.evaluate(() => (window as unknown as { __harnessClicks?: string[] }).__harnessClicks ?? []);
      expect(clicks).toEqual(expect.arrayContaining(['retry', 'export', 'notifications', 'close']));
      await page.screenshot({ path: join(evidenceDir, `error-notice-long-1024x700-${theme}.png`) });
    }
  } finally {
    await page.close();
  }
});

test('ErrorCenter drawer in 通知 contains long errors without horizontal overflow and export stays clickable after scroll', async () => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  try {
    for (const theme of ['light', 'dark'] as const) {
      await openScene(page, 'error-center', 1024, 700, theme);
      const drawerBody = page.locator('.ui-drawer-body');
      await expect(page.locator('.ui-error-center-row').first()).toBeVisible();
      const before = await drawerBody.evaluate((el) => ({
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      }));
      expect(before.scrollWidth, 'drawer body no horizontal overflow').toBeLessThanOrEqual(before.clientWidth);
      expect(before.scrollHeight, 'drawer body scrolls vertically with many errors').toBeGreaterThan(before.clientHeight);
      const center = await page.locator('.ui-error-center').evaluate((el) => ({
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
      }));
      expect(center.scrollWidth).toBeLessThanOrEqual(center.clientWidth);
      await drawerBody.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      const exportAll = page.getByTestId('error-center-export-diagnostics');
      await expect(exportAll).toBeInViewport();
      await exportAll.click();
      await page.getByTestId('error-center-row').first().scrollIntoViewIfNeeded();
      await page.getByTestId('error-export-problem').first().click();
      const clicks = await page.evaluate(() => (window as unknown as { __harnessClicks?: string[] }).__harnessClicks ?? []);
      expect(clicks).toContain('export-all');
      expect(clicks.some((c) => c.startsWith('export-'))).toBe(true);
      await page.screenshot({ path: join(evidenceDir, `error-center-long-1024x700-${theme}.png`) });
    }
  } finally {
    await page.close();
  }
});

test('UpdateDialog long release notes/URL wraps without clipping, body is not overflow-x hidden, actions stay visible and clickable', async () => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  try {
    for (const theme of ['light', 'dark'] as const) {
      await openScene(page, 'update-notes', 1024, 700, theme);
      const dialog = page.getByTestId('update-dialog');
      await expect(dialog).toBeVisible();
      const m = await page.evaluate(() => {
        const q = (sel: string) => document.querySelector(sel) as HTMLElement;
        const metric = (el: HTMLElement) => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return {
            rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right },
            clientWidth: el.clientWidth,
            scrollWidth: el.scrollWidth,
            clientHeight: el.clientHeight,
            scrollHeight: el.scrollHeight,
            overflowX: cs.overflowX,
            overflowY: cs.overflowY,
            overflowWrap: cs.overflowWrap,
            wordBreak: cs.wordBreak,
            minWidth: cs.minWidth,
          };
        };
        const body = q('.ui-modal-body');
        const notes = q('.update-dialog-notes');
        const summary = q('.update-dialog-summary');
        const highlights = q('.update-dialog-highlights');
        const actions = q('.update-dialog-actions');
        const buttons = Array.from(actions.querySelectorAll('button')).map((b) => {
          const r = b.getBoundingClientRect();
          return { text: b.textContent ?? '', top: r.top, bottom: r.bottom, left: r.left, right: r.right };
        });
        return {
          modal: metric(q('.ui-modal')),
          body: metric(body),
          notes: metric(notes),
          summary: metric(summary),
          highlights: metric(highlights),
          actions: metric(actions),
          buttons,
          notesText: notes.textContent ?? '',
          vw: window.innerWidth,
          vh: window.innerHeight,
          docClientWidth: document.documentElement.clientWidth,
          docScrollWidth: document.documentElement.scrollWidth,
        };
      });
      expect(m.notesText).toContain('verylongsegment'.repeat(60));
      expect(m.notesText).toContain('f'.repeat(220));
      expect(m.notesText).toContain('very-long-folder-name');
      expect(m.docScrollWidth, 'documentElement no horizontal scroll').toBeLessThanOrEqual(m.docClientWidth);
      expect(m.body.overflowX, 'ui-modal-body must not clip horizontally').not.toBe('hidden');
      expect(m.body.overflowX).toMatch(/auto|scroll/);
      expect(m.body.scrollWidth, 'modal body no horizontal overflow').toBeLessThanOrEqual(m.body.clientWidth);
      expect(m.body.scrollHeight, 'long update notes scroll vertically inside modal body').toBeGreaterThan(m.body.clientHeight);
      for (const [name, el] of [
        ['notes', m.notes], ['summary', m.summary], ['highlights', m.highlights], ['actions', m.actions],
      ] as const) {
        expect(el.scrollWidth, `${name} no horizontal overflow`).toBeLessThanOrEqual(el.clientWidth);
      }
      expect(m.summary.rect.left).toBeGreaterThanOrEqual(0);
      expect(m.summary.rect.right).toBeLessThanOrEqual(m.vw);
      expect(m.actions.rect.top, 'sticky actions top').toBeGreaterThanOrEqual(0);
      expect(m.actions.rect.bottom, 'sticky actions bottom').toBeLessThanOrEqual(m.vh);
      for (const button of m.buttons) {
        expect(button.top, `${button.text} top`).toBeGreaterThanOrEqual(0);
        expect(button.bottom, `${button.text} bottom`).toBeLessThanOrEqual(m.vh);
        expect(button.left).toBeGreaterThanOrEqual(0);
        expect(button.right).toBeLessThanOrEqual(m.vw);
      }
      await page.screenshot({ path: join(evidenceDir, `update-dialog-long-top-1024x700-${theme}.png`) });
      // Scroll to the bottom: last highlight is reachable and sticky actions remain visible.
      const scrolled = await page.evaluate(() => {
        const body = document.querySelector('.ui-modal-body') as HTMLElement;
        body.scrollTop = body.scrollHeight;
        const last = document.querySelector('.update-dialog-highlights li:last-child') as HTMLElement;
        const bodyRect = body.getBoundingClientRect();
        const lastRect = last.getBoundingClientRect();
        const actionsRect = (document.querySelector('.update-dialog-actions') as HTMLElement).getBoundingClientRect();
        return {
          scrollTop: body.scrollTop,
          lastVisible: lastRect.bottom <= bodyRect.bottom + 1 && lastRect.top >= bodyRect.top - 1,
          actionsVisible: actionsRect.top >= 0 && actionsRect.bottom <= window.innerHeight,
        };
      });
      expect(scrolled.scrollTop).toBeGreaterThan(0);
      expect(scrolled.lastVisible, 'last highlight reachable by scrolling').toBe(true);
      expect(scrolled.actionsVisible, 'actions remain visible after scroll').toBe(true);
      await page.screenshot({ path: join(evidenceDir, `update-dialog-long-1024x700-${theme}.png`) });
      await dialog.getByRole('button', { name: '立即下载' }).click();
      await dialog.getByRole('button', { name: '稍后提醒' }).click();
      const clicks = await page.evaluate(() => (window as unknown as { __harnessClicks?: string[] }).__harnessClicks ?? []);
      expect(clicks).toEqual(expect.arrayContaining(['update-download', 'update-defer', 'update-close']));
    }
  } finally {
    await page.close();
  }
});

test('Settings update pane long release notes/URL wraps without horizontal overflow', async () => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  try {
    for (const theme of ['light', 'dark'] as const) {
      await openScene(page, 'settings-update', 1024, 700, theme);
      const summary = page.locator('.settings-update-summary');
      await expect(summary).toBeVisible();
      await expect(summary).toContainText('verylongsegment');
      const m = await page.evaluate(() => {
        const surface = document.querySelector('.ui-surface-body') as HTMLElement;
        const summaryEl = document.querySelector('.settings-update-summary') as HTMLElement;
        const highlightsEl = document.querySelector('.settings-update-highlights') as HTMLElement;
        const url = document.querySelector('.settings-update-url') as HTMLTextAreaElement | null;
        const metric = (el: HTMLElement) => ({ clientWidth: el.clientWidth, scrollWidth: el.scrollWidth });
        return {
          surface: metric(surface),
          summary: metric(summaryEl),
          highlights: metric(highlightsEl),
          htmlClientWidth: document.documentElement.clientWidth,
          htmlScrollWidth: document.documentElement.scrollWidth,
          summaryWrap: getComputedStyle(summaryEl).overflowWrap,
          highlightsWrap: getComputedStyle(highlightsEl).overflowWrap,
          urlValueLength: url?.value.length ?? 0,
        };
      });
      expect(m.htmlScrollWidth).toBeLessThanOrEqual(m.htmlClientWidth);
      expect(m.surface.scrollWidth).toBeLessThanOrEqual(m.surface.clientWidth);
      expect(m.summary.scrollWidth).toBeLessThanOrEqual(m.summary.clientWidth);
      expect(m.highlights.scrollWidth).toBeLessThanOrEqual(m.highlights.clientWidth);
      expect(m.summaryWrap).toBe('anywhere');
      expect(m.highlightsWrap).toBe('anywhere');
      expect(m.urlValueLength).toBeGreaterThan(200);
      await page.screenshot({ path: join(evidenceDir, `settings-update-long-1024x700-${theme}.png`) });
    }
  } finally {
    await page.close();
  }
});

test('Settings recent diagnostics export history wraps long problem codes/error codes without horizontal overflow', async () => {
  test.setTimeout(120_000);
  const page = await browser.newPage();
  try {
    for (const theme of ['light', 'dark'] as const) {
      await openScene(page, 'settings-history', 1024, 700, theme);
      const history = page.getByTestId('diagnostics-export-history');
      await expect(history).toBeVisible();
      await history.scrollIntoViewIfNeeded();
      await expect(history).toContainText('E-ABCDEF0123456789');
      await expect(history).toContainText('DIAG_UNBROKEN_CODE_');
      const m = await page.evaluate(() => {
        const surface = document.querySelector('.ui-surface-body') as HTMLElement;
        const rows = Array.from(document.querySelectorAll('[data-testid="diagnostics-export-history-row"]')) as HTMLElement[];
        return {
          htmlClientWidth: document.documentElement.clientWidth,
          htmlScrollWidth: document.documentElement.scrollWidth,
          surfaceClientWidth: surface.clientWidth,
          surfaceScrollWidth: surface.scrollWidth,
          overflows: rows.map((row) => {
            const r = row.getBoundingClientRect();
            const s = surface.getBoundingClientRect();
            return { rowScrollWidth: row.scrollWidth, rowClientWidth: row.clientWidth, inside: r.right <= s.right + 1 };
          }),
        };
      });
      expect(m.htmlScrollWidth).toBeLessThanOrEqual(m.htmlClientWidth);
      expect(m.surfaceScrollWidth).toBeLessThanOrEqual(m.surfaceClientWidth);
      for (const row of m.overflows) {
        expect(row.rowScrollWidth).toBeLessThanOrEqual(row.rowClientWidth);
        expect(row.inside).toBe(true);
      }
      await page.screenshot({ path: join(evidenceDir, `settings-history-long-1024x700-${theme}.png`) });
    }
  } finally {
    await page.close();
  }
});
