import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(desktopRoot, '..', '..');
const evidenceDir = process.env.SPARKII_UI_EVIDENCE_DIR || join(repoRoot, '.acceptance-out', 'ui-fix-0-2-6');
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
      win.unmaximize();
      win.setSize(size.width, size.height);
      win.center();
    }
  }, { width, height });
  await new Promise((resolve) => setTimeout(resolve, 350));
}

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate((next) => {
    document.documentElement.classList.toggle('dark', next === 'dark');
  }, theme);
  await page.waitForTimeout(100);
}

async function dialogMetrics(page: Page) {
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
    const modal = one('.ui-modal');
    const body = one('.ui-modal-body');
    const dialog = one('[data-testid="diagnostics-export-dialog"]');
    const scroll = one('[data-testid="diagnostics-dialog-scroll"]');
    const actions = one('[data-testid="diagnostics-dialog-actions"]');
    const close = one('.ui-modal .ui-dismiss');
    const picker = one('[data-testid="diagnostics-session-picker"]');
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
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

async function expectDialogLayout(page: Page) {
  const m = await dialogMetrics(page);
  expect(m.modal, 'modal exists').not.toBeNull();
  expect(m.dialog, 'dialog exists').not.toBeNull();
  expect(m.doc.htmlScrollWidth, 'documentElement no horizontal scroll').toBeLessThanOrEqual(m.doc.htmlClientWidth);
  expect(m.doc.bodyScrollWidth, 'body no horizontal scroll').toBeLessThanOrEqual(m.doc.bodyClientWidth);
  for (const [name, el] of [
    ['modal', m.modal], ['body', m.body], ['dialog', m.dialog], ['scroll', m.scroll], ['actions', m.actions],
  ] as const) {
    if (!el) continue;
    expect(el.scrollWidth, `${name} scrollWidth <= clientWidth`).toBeLessThanOrEqual(el.clientWidth);
    expect(el.overflowX, `${name} no horizontal scroll container`).not.toBe('auto');
    expect(el.overflowX, `${name} no horizontal scroll container`).not.toBe('scroll');
  }
  expectInsideViewport(m.modal!.rect, m.viewport, 'modal');
  expectInsideViewport(m.actions!.rect, m.viewport, 'dialog footer');
  expectInsideViewport(m.close!, m.viewport, 'close button');
  expect(m.picker, 'picker exists').not.toBeNull();
  expect(m.picker!.overflowY).toMatch(/auto|scroll/);
  expect(m.picker!.scrollHeight, 'session picker internally scrollable').toBeGreaterThan(m.picker!.clientHeight);
  return m;
}

test.beforeEach(() => { test.setTimeout(240_000); });
test.afterEach(() => {
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
  }
});

test('real Electron app: account feedback entry, 20 sessions, all viewports/themes bounded dialog, success result, error center + settings history layout', async () => {
  mkdirSync(evidenceDir, { recursive: true });
  const root = tempRoot('sparkii-ui-electron-');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const { app, page } = await launchIsolatedApp(root);
  try {
    for (let i = 0; i < 20; i += 1) {
      const res = await page.evaluate(async (ws) => window.sparkii.createSession({
        profileId: 'general', workspacePath: ws, workspaceKind: 'user',
      }), workspace);
      expect(res, `createSession ${i}`).toMatchObject({ ok: true });
    }
    await expect.poll(async () => page.evaluate(async () => (await window.sparkii.diagnosticsListSessions()).length), { timeout: 30_000 }).toBe(20);

    const longError = await page.evaluate(() => window.sparkii.appendError({
      id: 'layout-long-error',
      message: `超长错误信息 ${'无断点长文本'.repeat(60)}${'y'.repeat(220)}`,
      source: 'E2E-LAYOUT',
      component: 'main',
      errorCode: `E2E_${'LONG_CODE_'.repeat(24)}`,
      createdAt: Date.now(),
    }));
    expect(longError.problemCode).toMatch(/^E-[0-9A-F]{12}$/);

    await resizeWindow(app, 1024, 700);
    await setTheme(page, 'light');
    await page.getByRole('button', { name: '账号' }).click();
    const drawer = page.getByRole('dialog', { name: '账号' });
    await expect(drawer).toBeVisible();
    const feedbackButton = page.getByTestId('account-feedback-open');
    await feedbackButton.scrollIntoViewIfNeeded();
    await expect(feedbackButton).toBeInViewport();
    const drawerMetrics = await page.evaluate(() => {
      const drawerEl = document.querySelector('.ui-drawer') as HTMLElement;
      const body = document.querySelector('.ui-drawer-body') as HTMLElement;
      const section = document.querySelector('[data-testid="account-feedback-section"]') as HTMLElement;
      const dr = drawerEl.getBoundingClientRect();
      const br = body.getBoundingClientRect();
      return {
        drawer: { top: dr.top, bottom: dr.bottom, left: dr.left, right: dr.right, clientWidth: drawerEl.clientWidth, scrollWidth: drawerEl.scrollWidth },
        body: { top: br.top, bottom: br.bottom, clientWidth: body.clientWidth, scrollWidth: body.scrollWidth, overflowX: getComputedStyle(body).overflowX, overflowY: getComputedStyle(body).overflowY },
        section: { clientWidth: section.clientWidth, scrollWidth: section.scrollWidth },
        vw: window.innerWidth, vh: window.innerHeight,
      };
    });
    expect(drawerMetrics.drawer.right).toBeLessThanOrEqual(drawerMetrics.vw);
    expect(drawerMetrics.drawer.left).toBeGreaterThanOrEqual(0);
    expect(drawerMetrics.drawer.bottom).toBeLessThanOrEqual(drawerMetrics.vh);
    expect(drawerMetrics.body.scrollWidth).toBeLessThanOrEqual(drawerMetrics.body.clientWidth);
    expect(drawerMetrics.section.scrollWidth).toBeLessThanOrEqual(drawerMetrics.section.clientWidth);
    await page.screenshot({ path: join(evidenceDir, 'electron-account-drawer-1024x700-light.png') });
    await feedbackButton.click();

    const dialog = page.getByTestId('diagnostics-export-dialog');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await dialog.getByRole('checkbox', { name: '包含选中会话的已脱敏对话' }).check();
    await expect(page.getByTestId('diagnostics-session-picker')).toBeVisible({ timeout: 15_000 });
    const options = page.locator('[data-testid="diagnostics-session-option"] input');
    await expect.poll(async () => options.count(), { timeout: 15_000 }).toBe(20);
    for (let i = 0; i < 5; i += 1) await options.nth(i).check();

    const viewports = [
      { width: 1024, height: 700 },
      { width: 1280, height: 800 },
      { width: 1366, height: 768 },
      { width: 1920, height: 1080 },
    ];
    for (const { width, height } of viewports) {
      await resizeWindow(app, width, height);
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme);
        const m = await expectDialogLayout(page);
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
          };
        });
        expect(pickerScroll.maxScroll).toBeGreaterThan(0);
        expect(pickerScroll.scrollTop).toBeGreaterThan(0);
        expect(pickerScroll.lastVisible).toBe(true);
        expect(m.viewport.width).toBe(width);
        await page.screenshot({ path: join(evidenceDir, `electron-dialog-${width}x${height}-${theme}.png`) });
      }
    }

    // Bottom action clickable in real app at smallest viewport.
    await resizeWindow(app, 1024, 700);
    await setTheme(page, 'light');
    const footer = page.getByTestId('diagnostics-dialog-actions');
    await footer.getByRole('button', { name: '预览' }).click();
    await expect(page.getByTestId('diagnostics-preview')).toBeVisible({ timeout: 30_000 });
    await expectDialogLayout(page);
    await page.locator('.ui-modal .ui-dismiss').click();
    await expect(dialog).toHaveCount(0);

    // Error center (通知) long error layout + export entry opens dialog.
    await page.getByRole('button', { name: /通知/ }).first().click();
    const errorRow = page.locator('[data-testid="error-center-row"]', { hasText: longError.problemCode });
    await expect(errorRow).toBeVisible({ timeout: 15_000 });
    const errorCenterMetrics = await page.evaluate(() => {
      const body = document.querySelector('.ui-drawer-body') as HTMLElement;
      const center = document.querySelector('.ui-error-center') as HTMLElement;
      const actions = document.querySelector('.ui-error-center-actions') as HTMLElement;
      const ar = actions.getBoundingClientRect();
      return {
        bodyClientWidth: body.clientWidth,
        bodyScrollWidth: body.scrollWidth,
        centerClientWidth: center.clientWidth,
        centerScrollWidth: center.scrollWidth,
        actionsTop: ar.top,
        actionsBottom: ar.bottom,
        vh: window.innerHeight,
      };
    });
    expect(errorCenterMetrics.bodyScrollWidth).toBeLessThanOrEqual(errorCenterMetrics.bodyClientWidth);
    expect(errorCenterMetrics.centerScrollWidth).toBeLessThanOrEqual(errorCenterMetrics.centerClientWidth);
    expect(errorCenterMetrics.actionsTop).toBeGreaterThanOrEqual(0);
    expect(errorCenterMetrics.actionsBottom).toBeLessThanOrEqual(errorCenterMetrics.vh);
    await page.screenshot({ path: join(evidenceDir, 'electron-error-center-1024x700-light.png') });
    await page.getByTestId('error-center-export-diagnostics').click();
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expectDialogLayoutMissingPicker(page);
    await page.locator('.ui-modal .ui-dismiss').click();
    await expect(dialog).toHaveCount(0);
    await page.locator('.ui-drawer .ui-dismiss').click();

    // Success result state + recent export history layout in real app.
    await setTheme(page, 'light');
    await page.getByRole('button', { name: '账号' }).click();
    await page.getByTestId('account-feedback-open').click();
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    const savePath = join(root, 'layout-export.zip');
    const patched = await app.evaluate(({ dialog: electronDialog }, target) => {
      electronDialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
      return true;
    }, savePath);
    expect(patched).toBe(true);
    await dialog.getByRole('button', { name: '导出诊断包' }).click();
    await expect(page.getByTestId('diagnostics-export-result')).toBeVisible({ timeout: 60_000 });
    await expectDialogLayoutMissingPicker(page);
    await page.screenshot({ path: join(evidenceDir, 'electron-dialog-result-1024x700-light.png') });
    await page.getByTestId('diagnostics-dialog-actions').getByRole('button', { name: '关闭', exact: true }).click();
    await expect(dialog).toHaveCount(0);

    await page.getByRole('button', { name: '账号' }).click();
    await page.getByRole('dialog', { name: '账号' }).getByRole('button', { name: /^设置/ }).click();
    await page.getByRole('button', { name: '智能体与运行' }).click();
    const history = page.getByTestId('diagnostics-export-history');
    await expect(history).toBeVisible({ timeout: 15_000 });
    await history.scrollIntoViewIfNeeded();
    const historyMetrics = await page.evaluate(() => {
      const surface = document.querySelector('.ui-surface-body') as HTMLElement;
      const rows = Array.from(document.querySelectorAll('[data-testid="diagnostics-export-history-row"]')) as HTMLElement[];
      return {
        surfaceClientWidth: surface.clientWidth,
        surfaceScrollWidth: surface.scrollWidth,
        rows: rows.map((row) => ({ clientWidth: row.clientWidth, scrollWidth: row.scrollWidth })),
      };
    });
    expect(historyMetrics.surfaceScrollWidth).toBeLessThanOrEqual(historyMetrics.surfaceClientWidth);
    for (const row of historyMetrics.rows) expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    await page.screenshot({ path: join(evidenceDir, 'electron-settings-history-1024x700-light.png') });
  } finally {
    await app.close().catch(() => undefined);
  }
});

async function expectDialogLayoutMissingPicker(page: Page) {
  const m = await dialogMetrics(page);
  expect(m.modal).not.toBeNull();
  expect(m.doc.htmlScrollWidth).toBeLessThanOrEqual(m.doc.htmlClientWidth);
  expect(m.modal!.scrollWidth).toBeLessThanOrEqual(m.modal!.clientWidth);
  expect(m.scroll!.scrollWidth).toBeLessThanOrEqual(m.scroll!.clientWidth);
  expectInsideViewport(m.modal!.rect, m.viewport, 'modal');
  expectInsideViewport(m.actions!.rect, m.viewport, 'dialog footer');
  expectInsideViewport(m.close!, m.viewport, 'close button');
}
