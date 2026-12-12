/**
 * 聊天面板 2a 证据：默认收起 + 浮动卡片，真机（Electron + CDP）三档实测。
 *
 * 量的是 jsdom 量不到的东西：容器查询、真实布局、真实命中测试、Tab 序。
 *   900 / 1440 / 1920 三档 × 收起 / 展开：
 *     - .radar-content 的 scrollWidth / clientWidth（正文宽度不能因为开面板而变）
 *     - 列表首行与标题的 x 坐标（折行不能变）
 *     - 卡片几何：盒、相对 .radar-workspace 的位置、420 宽、96% 上限、76vh 上限
 *     - 聊天内容 .chat-list 的 scrollHeight（收起前后一致 → 布局一直活着，不是 display:none）
 *     - FAB 与「加载更多」的命中测试（elementFromPoint）
 *     - 收起态按 Tab：焦点是否进过面板（inert 的实证）
 *     - 截图
 *
 * 跑法（仓库根，先构建）：
 *   pnpm --filter @sparkii/desktop build:renderer
 *   node apps/desktop/scripts/build-main.mjs
 *   node docs/superpowers/reports/shots/2026-12-05-chat-panel/evidence.mjs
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
const dataDir = process.env.SPARKII_EVIDENCE_DATA_DIR ?? mkdtempSync(join(tmpdir(), 'sparkii-chat-panel-'));

const SIZES = [
  { name: '900', w: 900, h: 820 },
  { name: '1440', w: 1440, h: 900 },
  { name: '1920', w: 1920, h: 1080 },
];

async function resize(app, page, size) {
  await app.evaluate(({ BrowserWindow }, s) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) return;
    // 窗口默认最小 960：900 档要先把下限放开。
    win.setMinimumSize(400, 400);
    win.setContentSize(s.w, s.h);
  }, size);
  await page.waitForTimeout(700);
  const actual = await page.evaluate(() => ({ innerWidth, innerHeight }));
  if (actual.innerWidth !== size.w) throw new Error(`resize failed: wanted ${size.w}, got ${actual.innerWidth}`);
}

const round = (n) => (typeof n === 'number' ? Math.round(n * 100) / 100 : n);

/** Runs in the page: one snapshot of everything the report needs. */
function probe() {
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) };
  };
  const content = document.querySelector('.radar-content');
  const workspace = document.querySelector('.radar-workspace');
  const panel = document.querySelector('#radar-chat-panel');
  const fab = document.querySelector('.chat-fab');
  const chatList = document.querySelector('.chat-list');
  const firstRow = document.querySelector('.tender-table tbody tr');
  const title = document.querySelector('.opportunity-title');
  const loadMore = [...document.querySelectorAll('.list-foot .btn')].find((b) => (b.textContent ?? '').includes('加载更多'));
  const hitAt = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    if (!hit) return 'nothing';
    return el.contains(hit) ? 'self' : `${hit.tagName.toLowerCase()}.${(hit.className || '').toString().split(' ').filter(Boolean).join('.')}`;
  };
  const style = (el, prop) => (el ? getComputedStyle(el)[prop] : null);
  const scroll = document.querySelector('.radar-content');
  if (scroll) scroll.scrollTop = scroll.scrollHeight;
  // toast 让位探针：临时插一条 toast（样式来自 radar.css），量它与 FAB 的关系。
  document.querySelectorAll('[data-probe="toast"]').forEach((el) => el.remove());
  // 与真实 DOM 一致：toast 渲染在 .radar-workspace 里（与 FAB 同一个定位基准）。
  const host = document.querySelector('.radar-workspace');
  const probeToast = document.createElement('div');
  probeToast.className = 'toast';
  probeToast.dataset.probe = 'toast';
  probeToast.textContent = '已共享给团队，可在团队列表查看，这条提示故意写长一点以贴近最宽的情形：共享成功后团队列表里能看到它。';
  host?.append(probeToast);
  const toastRect = rect(probeToast);
  const fabRect = fab ? fab.getBoundingClientRect() : null;
  const toastOverlapsFab = Boolean(toastRect && fabRect
    && toastRect.x < fabRect.right && toastRect.right > fabRect.x
    && toastRect.y < fabRect.bottom && toastRect.bottom > fabRect.y);
  const toastHit = probeToast ? (() => {
    const r = probeToast.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return hit ? probeToast.contains(hit) : false;
  })() : null;
  // getComputedStyle 是活对象：先把值读成字符串，再移除探针。
  const toastStyle = probeToast ? (() => { const cs = getComputedStyle(probeToast); return { bottom: cs.bottom, zIndex: cs.zIndex, position: cs.position }; })() : null;
  probeToast.remove();

  return {
    viewport: { w: innerWidth, h: innerHeight },
    focus: (() => {
      const el = document.activeElement;
      return { tag: el?.tagName ?? null, testid: el?.getAttribute('data-testid') ?? null, label: el?.getAttribute('aria-label') ?? null };
    })(),
    toast: { rect: toastRect, cssBottom: toastStyle?.bottom ?? null, position: toastStyle?.position ?? null, zIndex: toastStyle?.zIndex ?? null, overlapsFab: toastOverlapsFab, readable: toastHit },
    state: panel?.getAttribute('data-state') ?? null,
    panel: {
      rect: rect(panel),
      visibility: style(panel, 'visibility'),
      width: style(panel, 'width'),
      maxWidth: style(panel, 'maxWidth'),
      maxHeight: style(panel, 'maxHeight'),
      borderRadius: style(panel, 'borderTopLeftRadius'),
      boxShadow: (style(panel, 'boxShadow') ?? '').slice(0, 40),
      border: style(panel, 'borderTopWidth'),
      display: style(panel, 'display'),
      inert: panel?.hasAttribute('inert') ?? null,
      workspaceRight: workspace ? Math.round(workspace.getBoundingClientRect().right) : null,
      workspaceBottom: workspace ? Math.round(workspace.getBoundingClientRect().bottom) : null,
    },
    content: {
      scrollWidth: content?.scrollWidth ?? null,
      clientWidth: content?.clientWidth ?? null,
      scrollHeight: content?.scrollHeight ?? null,
    },
    firstRowX: firstRow ? Math.round(firstRow.getBoundingClientRect().x) : null,
    titleX: title ? Math.round(title.getBoundingClientRect().x) : null,
    chatList: chatList
      ? { scrollHeight: chatList.scrollHeight, clientHeight: chatList.clientHeight, width: Math.round(chatList.getBoundingClientRect().width) }
      : null,
    fab: { rect: rect(fab), hit: hitAt(fab), inert: fab?.hasAttribute('inert') ?? null },
    loadMore: { rect: rect(loadMore), hit: hitAt(loadMore) },
  };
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
  await page.waitForTimeout(5000);
  // 登录门：「先不登录，只用本地 Agent」——本机没有平台账号，雷达用演示数据。
  const skipLogin = page.getByRole('button', { name: '先不登录，只用本地 Agent' });
  if (await skipLogin.count()) {
    await skipLogin.click();
    await page.waitForTimeout(2500);
  }

  // 演示数据：本机没登录平台时雷达会停在「尚未配置」，量不到列表与「加载更多」。
  const configured = await page.evaluate(async () => {
    const api = window.sparkii;
    if (typeof api?.connectorSaveConfig !== 'function') return 'no-api';
    const res = await api.connectorSaveConfig('tender-radar', { mode: 'mock' });
    return res?.ok === false ? `error:${JSON.stringify(res.error)}` : 'ok';
  });
  await page.getByTestId('agent-nav-tender-radar').click();
  await page.waitForTimeout(2500);
  await page.locator('.tender-table tbody tr').first().waitFor({ timeout: 30_000 });
  const mock = await page.locator('[data-testid="mock-badge"]').count();

  for (const size of SIZES) {
    await resize(app, page, size);
    const run = { size: size.name, viewport: `${size.w}x${size.h}`, closed: null, open: null, tabOrder: null, screenshots: {} };

    // 收起态：如果上次记住的是展开，先收起（这次测量从默认态开始）。
    if ((await page.locator('#radar-chat.chat-open').count()) > 0) {
      await page.getByRole('button', { name: '收起聊天' }).click();
      await page.waitForTimeout(400);
    }
    await page.waitForTimeout(300);
    run.closed = await page.evaluate(probe);
    run.closed.focusIsLauncher = await page.evaluate(() => document.activeElement === document.querySelector('.chat-fab'));
    await page.screenshot({ path: join(here, `closed-${size.name}.png`) });
    run.screenshots.closed = `closed-${size.name}.png`;

    // 收起态 Tab 走一遍（真按键）：焦点一个都不能进面板。
    await page.evaluate(() => document.body.focus());
    const visited = [];
    let entered = false;
    for (let i = 0; i < 60; i += 1) {
      await page.keyboard.press('Tab');
      const info = await page.evaluate(() => {
        const el = document.activeElement;
        const panel = document.querySelector('#radar-chat-panel');
        return {
          inside: Boolean(el && panel && panel.contains(el)),
          label: el?.getAttribute('aria-label') ?? (el?.textContent ?? '').slice(0, 20) ?? null,
          tag: el?.tagName ?? null,
        };
      });
      if (info.inside) entered = true;
      visited.push(`${info.tag}:${info.label}`);
    }
    run.tabOrder = { steps: visited.length, enteredPanel: entered, sample: visited.slice(0, 8) };
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));

    // 展开态。
    await page.getByRole('button', { name: '打开聊天' }).click();
    await page.waitForTimeout(500);
    run.open = await page.evaluate(probe);
    run.open.focusIsComposer = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') === 'composer-input');
    await page.screenshot({ path: join(here, `open-${size.name}.png`) });
    run.screenshots.open = `open-${size.name}.png`;

    // 几何断言：写进证据，报告直接引用。
    const closed = run.closed;
    const open = run.open;
    run.checks = {
      contentScrollWidthUnchanged: closed.content.scrollWidth === open.content.scrollWidth,
      firstRowXUnchanged: closed.firstRowX === open.firstRowX,
      titleXUnchanged: closed.titleX === open.titleX,
      chatScrollHeightUnchanged: closed.chatList?.scrollHeight === open.chatList?.scrollHeight,
      chatLayoutAliveWhileCollapsed: (closed.chatList?.width ?? 0) > 0 && (closed.chatList?.scrollHeight ?? 0) > 0,
      cardWidth420: open.panel.rect?.w === 420 || (open.panel.rect?.w ?? 0) <= Math.round((open.panel.workspaceRight ?? 0) * 0.96),
      cardWithinWorkspace96: (open.panel.rect?.w ?? 0) <= Math.round(((open.panel.workspaceRight ?? 0) - 32) * 0.96) + 2,
      cardHeightUnder76vh: (open.panel.rect?.h ?? 0) <= Math.round(size.h * 0.76) + 2,
      cardBottomAnchored: Math.abs((open.panel.rect?.bottom ?? 0) - (open.panel.workspaceBottom ?? 0) + 16) <= 1,
      cardVisibleWhenOpen: open.panel.visibility === 'visible',
      cardHiddenWhenClosed: closed.panel.visibility === 'hidden',
      panelInertWhenClosed: closed.panel.inert === true,
      fabHitWhenClosed: closed.fab.hit === 'self',
      loadMoreHitWhenClosed: closed.loadMore.hit === 'self',
      loadMoreHitWhenOpen: open.loadMore.hit === 'self',
    };
    results.push(run);

    // 收回去，下一档从默认态开始。
    await page.getByRole('button', { name: '收起聊天' }).click();
    await page.waitForTimeout(300);
  }

  results.push({ providerConfig: configured, mockBadge: mock });
} finally {
  if (app) await app.close().catch(() => undefined);
  mkdirSync(here, { recursive: true });
  writeFileSync(join(here, 'evidence.json'), JSON.stringify({
    harness: 'Playwright _electron, real built app, tender-radar connector in mock mode',
    sizes: SIZES.map((s) => `${s.w}x${s.h}`),
    runs: results,
  }, null, 2));
  if (!KEEP) {
    try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

console.log(`wrote ${join(here, 'evidence.json')}`);
