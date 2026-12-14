// 真机只读复验（2026-12-15 详情页五条修复）。
//
// 平台连接用的是**本机现在的登录态**（数据目录整份拷到本工作区 `_live/data`），跑的是真主进程 +
// 真 IPC + 真渲染 + 真平台。写动作一个都不做：
//   · 「认领并跟进」「更新跟进状态」「生成团队详评」都只点到 **APP 内模态出现** 就按「取消」；
//   · 主进程的 `dialog.showMessageBox` 在运行期被计数（期望 0）；
//   · 平台请求清单只允许 GET。
//
// 产物：docs/superpowers/reports/2026-12-15-radar-detail-fixes/live/
import { _electron as electron } from 'file:///C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-detail-fixes/apps/desktop/node_modules/@playwright/test/index.mjs';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const WORKSPACE = 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-detail-fixes';
const outDir = join(WORKSPACE, 'docs/superpowers/reports/2026-12-15-radar-detail-fixes/live');
const dataDir = join(WORKSPACE, '_live/data');
const userDir = join(WORKSPACE, '_live/user-data');
for (const dir of [outDir, userDir]) {
  const normalized = dir.replace(/\\/g, '/').toLowerCase();
  if (!normalized.startsWith(WORKSPACE.toLowerCase())) throw new Error(`refusing to write outside the workspace: ${dir}`);
  mkdirSync(dir, { recursive: true });
}
if (!existsSync(join(dataDir, 'keyring', 'platform-session.enc'))) throw new Error(`no platform session in the copied data dir: ${dataDir}`);

// owner 指定的团队商机；列表里找不到就退回第一条（报告里会写清用的是哪条）。
const WANT_ID = 'fa3b9b1ffad44bd0bbff62174496c58c';
const WANT_TITLE = '黔江区管道直饮水项目EPC工程总承包';

const logPath = join(dataDir, 'logs', 'sparkii.log.jsonl');
const startedAt = Date.now();
const app = await electron.launch({
  args: ['.', `--user-data-dir=${userDir}`],
  cwd: join(WORKSPACE, 'apps/desktop'),
  env: { ...process.env, SPARKII_DATA_DIR: dataDir, SPARKII_AUDIT_RETENTION: 'off' },
});
const page = await app.firstWindow();
await page.waitForLoadState('domcontentloaded');
await page.waitForFunction(() => Boolean(window.sparkii?.platformLogin), undefined, { timeout: 60_000 });
await page.waitForTimeout(2500);

// 主进程原生 messagebox 计数：把 dialog.showMessageBox 换成计数包装（只计数，不阻断）。
await app.evaluate(({ dialog }) => {
  const host = globalThis;
  host.__messageBoxCalls = 0;
  const original = dialog.showMessageBox.bind(dialog);
  dialog.showMessageBox = async (...args) => { host.__messageBoxCalls += 1; return original(...args); };
});
const messageBoxCalls = () => app.evaluate(() => globalThis.__messageBoxCalls ?? 0);

const platformStatus = await page.evaluate(async () => window.sparkii.platformStatus?.() ?? null);
const bodyText = await page.evaluate(() => document.body.innerText);
if (/登录 SparkiiRAG/.test(bodyText)) throw new Error('app is on the login screen: the copied session did not work');

await page.getByRole('button', { name: '招标雷达' }).first().click();
await page.waitForTimeout(8000);
await page.waitForSelector('.table-scroll', { timeout: 60_000 });

const resize = async (width, height) => {
  await app.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setContentSize(size.width, size.height);
  }, { width, height });
  await page.waitForTimeout(900);
};
const scrollTop = async () => {
  await page.evaluate(() => { for (const node of [document.querySelector('.report-pane'), document.querySelector('.radar-content')]) if (node) node.scrollTop = 0; });
  await page.waitForTimeout(300);
};

async function openTender() {
  const row = page.locator('.opportunity-title').filter({ hasText: WANT_TITLE }).first();
  const scroller = page.locator('.table-scroll').first();
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  let found = false;
  for (let i = 0; i < 200; i += 1) {
    if (await row.count()) { found = true; break; }
    await scroller.evaluate((el) => { el.scrollTop += 600; });
    await page.waitForTimeout(120);
  }
  if (found) await row.click();
  else {
    await scroller.evaluate((el) => { el.scrollTop = 0; });
    await page.locator('.opportunity-title').first().click();
  }
  await page.waitForTimeout(7000);
  return page.evaluate((want) => {
    const text = document.body.innerText;
    return {
      title: document.querySelector('.detail-title-row h1')?.textContent ?? null,
      meta: document.querySelector('[data-testid="detail-meta"]')?.textContent ?? null,
      matchedWanted: text.includes(want) || location.href.includes(want),
      hasTeamTab: Boolean(document.querySelector('#radar-tab-team')),
      hasAnalysisBadge: Boolean(document.querySelector('.tab-count')),
    };
  }, WANT_TITLE);
}

const widthProbe = () => page.evaluate(() => {
  const box = (selector) => {
    const node = document.querySelector(selector);
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return { left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width), height: Math.round(rect.height) };
  };
  const container = document.querySelector('[data-testid="tender-radar"]');
  const containerRect = container?.getBoundingClientRect();
  const detail = box('.detail-view');
  const pane = document.querySelector('.report-pane');
  return {
    viewport: { width: innerWidth, height: innerHeight },
    container: containerRect ? { left: Math.round(containerRect.left), right: Math.round(containerRect.right), width: Math.round(containerRect.width) } : null,
    detail,
    wrap: box('.report-wrap'),
    factStrip: box('[data-testid="fact-strip"]'),
    judgement: box('[data-testid="judgement"]'),
    decisionMain: box('.decision-main'),
    decisionSide: box('.decision-side'),
    reportPane: box('.report-pane'),
    paneOverflow: pane ? pane.scrollWidth - pane.clientWidth : null,
    leftGap: detail && containerRect ? detail.left - Math.round(containerRect.left) : null,
    rightGap: detail && containerRect ? Math.round(containerRect.right) - detail.right : null,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});

const teamPanelProbe = () => page.evaluate(() => {
  const panel = document.getElementById('radar-panel-team');
  if (!panel) return null;
  const tables = [...panel.querySelectorAll('table')];
  const generate = panel.querySelector('[data-testid="team-generate"]');
  return {
    text: (panel.innerText ?? '').slice(0, 600),
    tables: tables.length,
    headers: panel.querySelectorAll('th').length,
    cells: panel.querySelectorAll('td').length,
    literalPipes: (panel.innerText ?? '').includes('|---'),
    firstTableHtml: tables[0]?.outerHTML.slice(0, 500) ?? null,
    inPlaceGenerate: generate ? { text: generate.textContent?.trim(), className: generate.className } : null,
    primaryCount: panel.querySelectorAll('.btn.primary').length,
    teamTabActive: document.getElementById('radar-tab-team')?.getAttribute('aria-selected') === 'true',
  };
});

const clickAndCancelModal = async (description, click) => {
  const messageboxesBefore = await messageBoxCalls();
  await click();
  const dialog = page.locator('[role="dialog"]').first();
  await dialog.waitFor({ state: 'visible', timeout: 5000 });
  const copy = (await dialog.innerText()).slice(0, 400);
  const messageboxesAfter = await messageBoxCalls();
  // 取消：模态底部的「取消」是 ConfirmModal 的取消键。
  await dialog.getByRole('button', { name: '取消', exact: true }).first().click();
  await page.waitForTimeout(500);
  const modalGone = (await page.locator('[role="dialog"]').count()) === 0;
  return { description, copy, messageboxesBefore, messageboxesAfter, nativeDialog: messageboxesAfter > messageboxesBefore, modalGone };
};

await resize(1440, 900);
const item = await openTender();
await scrollTop();

// ── 四档宽度 ──────────────────────────────────────────────
const widths = {};
for (const [width, height] of [[1024, 768], [1280, 800], [1440, 900], [1920, 1080]]) {
  await resize(width, height);
  await scrollTop();
  widths[`${width}`] = await widthProbe();
  if (width === 1920 || width === 1024) {
    await page.screenshot({ path: join(outDir, `${width === 1920 ? '01' : '03'}-detail-${width}.png`) });
  }
}

// ── ① 原生弹窗 → APP 内模态（只点到模态出现，随即取消） ──
await resize(1920, 1080);
await scrollTop();
const claimRow = await page.evaluate(() => {
  const row = document.querySelector('[data-who="claim"]');
  return { value: row?.querySelector('dd')?.textContent ?? null, title: row?.getAttribute('title') ?? null };
});
const claimClick = await clickAndCancelModal('点「认领并跟进」', async () => {
  await page.locator('[data-testid="claim-toggle"]').click();
});
const statusClick = await clickAndCancelModal('改「商机状态」为已暂停', async () => {
  await page.locator('select[aria-label="商机状态"]').selectOption('paused');
});
const generateClick = await clickAndCancelModal('点右栏「生成团队详评 / 重新生成详评」', async () => {
  await page.locator('[data-testid="generate-detail"]').click();
});

// ── ④ 滚到「团队详评」：就地入口 + ② 表格渲染 ──────────────
await page.locator('#radar-tab-team').scrollIntoViewIfNeeded();
await page.locator('#radar-tab-team').click();
await page.waitForTimeout(1200);
const team1920 = await teamPanelProbe();
await page.locator('#radar-panel-team').scrollIntoViewIfNeeded();
await page.screenshot({ path: join(outDir, '02-team-panel-1920.png') });

// 就地入口点了也只到模态（若这一版有就地按钮，说明是空态）。
let teamGenerateClick = null;
if (team1920?.inPlaceGenerate) {
  await page.locator('#radar-tab-team').scrollIntoViewIfNeeded();
  teamGenerateClick = await clickAndCancelModal('点详评区就地「生成团队详评」', async () => {
    await page.locator('[data-testid="team-generate"]').click();
  });
}

// ── ⑤ 认领人：可见文本里不许有 UUID ────────────────────────
const uuidVisible = await page.evaluate(() => {
  const pattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const row = document.querySelector('[data-who="claim"]');
  return { rowText: row?.querySelector('dd')?.textContent ?? null, bodyHasUuid: pattern.test(document.body.innerText) };
});

await resize(1024, 768);
await scrollTop();
await page.locator('#radar-tab-team').scrollIntoViewIfNeeded();
await page.locator('#radar-tab-team').click();
await page.waitForTimeout(1000);
const team1024 = await teamPanelProbe();
await page.locator('#radar-panel-team').scrollIntoViewIfNeeded();
await page.screenshot({ path: join(outDir, '04-team-panel-1024.png') });

// ── 平台请求清单：只读证据 ────────────────────────────────
const requests = existsSync(logPath)
  ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      const ctx = entry.ctx ?? {};
      return entry.ts >= startedAt && typeof ctx.method === 'string'
        ? [{ ts: entry.ts, service: ctx.service ?? 'platform', method: ctx.method, path: ctx.path, status: ctx.status }]
        : [];
    } catch { return []; }
  })
  : [];
const writes = requests.filter((entry) => entry.method !== 'GET');
const messageboxes = await messageBoxCalls();

writeFileSync(join(outDir, 'live.json'), JSON.stringify({
  startedAt, platformStatus, wantId: WANT_ID.slice(0, 8), item, widths,
  claimRow, claimClick, statusClick, generateClick, teamGenerateClick,
  team1920, team1024, uuidVisible, messageboxes, requests, writes,
}, null, 1));
console.log(JSON.stringify({
  platformStatus, item, messageboxes,
  widths: Object.fromEntries(Object.entries(widths).map(([key, value]) => [key, {
    viewport: value.viewport, containerWidth: value.container?.width, detailWidth: value.detail?.width,
    wrapWidth: value.wrap?.width, leftGap: value.leftGap, rightGap: value.rightGap,
    factStrip: value.factStrip?.width, judgement: value.judgement?.width, paneOverflow: value.paneOverflow,
  }])),
  claimRow, claimClick, statusClick, generateClick, teamGenerateClick,
  team1920: team1920 && { tables: team1920.tables, headers: team1920.headers, cells: team1920.cells, literalPipes: team1920.literalPipes, inPlaceGenerate: team1920.inPlaceGenerate, primaryCount: team1920.primaryCount },
  team1024: team1024 && { tables: team1024.tables, inPlaceGenerate: team1024.inPlaceGenerate },
  uuidVisible, requests: requests.length, writes,
}, null, 1));
await app.close();
console.log('done');
