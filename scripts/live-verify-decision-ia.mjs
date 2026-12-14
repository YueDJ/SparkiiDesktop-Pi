// 真机只读复验（2026-12-15 决策页第三项）。
//
// 平台连接用的是**本机现在的登录态**（`/api/v1/client/bootstrap` 200）：数据目录从
// `%LOCALAPPDATA%/SparkiiDesktop/data` **整份拷到本工作区** `_live/data`，跑的是真主进程 +
// 真 IPC + 真渲染 + 真平台，只有「写动作」被我们**不做**（不认领、不生成详评、不导入标书写作）。
//
// 只点：列表行、右栏「招标原文 / 同类中标」抄近路、tab 条。全部是读。
// 产物：docs/superpowers/reports/2026-12-15-radar-detail-ia/live/
//   01-first-screen-1440.png / 02-original-structured-1440.png / 03-cases-1440.png /
//   04-first-screen-1024.png / live.json（量出来的数字 + 平台请求清单）
import { _electron as electron } from 'file:///C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-detail-ia/apps/desktop/node_modules/@playwright/test/index.mjs';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const WORKSPACE = 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-detail-ia';
const outDir = join(WORKSPACE, 'docs/superpowers/reports/2026-12-15-radar-detail-ia/live');
const dataDir = join(WORKSPACE, '_live/data');
const userDir = join(WORKSPACE, '_live/user-data');
for (const dir of [outDir, userDir]) {
  const normalized = dir.replace(/\\/g, '/').toLowerCase();
  if (!normalized.startsWith(WORKSPACE.toLowerCase())) throw new Error(`refusing to write outside the workspace: ${dir}`);
  mkdirSync(dir, { recursive: true });
}
if (!existsSync(join(dataDir, 'keyring', 'platform-session.enc'))) throw new Error(`no platform session in the copied data dir: ${dataDir}`);

// 目标商机：真机上既有原文（67 chunk / 6 页）又有附件的团队商机；列表里找不到就退回第一行。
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

const platformStatus = await page.evaluate(async () => window.sparkii.platformStatus?.() ?? null);
const bodyText = await page.evaluate(() => document.body.innerText);
if (/登录 SparkiiRAG/.test(bodyText)) throw new Error('app is on the login screen: the copied session did not work');

/** 侧栏「招标雷达」：登录后被平台下发的团队商机列表就在这里。 */
await page.getByRole('button', { name: '招标雷达' }).first().click();
await page.waitForTimeout(8000);
await page.waitForSelector('.table-scroll', { timeout: 60_000 });

const resize = async (width, height) => {
  await app.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setContentSize(size.width, size.height);
  }, { width, height });
  await page.waitForTimeout(1000);
};
const scrollTop = async () => {
  await page.evaluate(() => { for (const node of [document.querySelector('.report-pane'), document.querySelector('.radar-content')]) if (node) node.scrollTop = 0; });
  await page.waitForTimeout(400);
};

async function openTender() {
  const row = page.locator('.opportunity-title').filter({ hasText: WANT_TITLE }).first();
  const scroller = page.locator('.table-scroll').first();
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  let found = false;
  for (let i = 0; i < 160; i += 1) {
    if (await row.count()) { found = true; break; }
    await scroller.evaluate((el) => { el.scrollTop += 600; });
    await page.waitForTimeout(150);
  }
  if (found) { await row.click(); }
  else {
    // 退回第一行（真机列表每天都在变；报告里会写清用的是哪条）。
    await scroller.evaluate((el) => { el.scrollTop = 0; });
    await page.locator('.opportunity-title').first().click();
  }
  await page.waitForTimeout(6000);
  return page.evaluate(() => ({
    title: document.querySelector('.detail-title-row h1')?.textContent ?? null,
    meta: document.querySelector('[data-testid="detail-meta"]')?.textContent ?? null,
  }));
}

const measureFirstScreen = () => page.evaluate(() => {
  const rect = (node) => { const r = node?.getBoundingClientRect(); return r ? { top: Math.round(r.top), bottom: Math.round(r.bottom) } : null; };
  const pane = document.querySelector('.report-pane');
  return {
    viewport: { width: innerWidth, height: innerHeight },
    horizontalOverflow: pane ? pane.scrollWidth - pane.clientWidth : null,
    factStrip: rect(document.querySelector('[data-testid="fact-strip"]')),
    judgement: rect(document.querySelector('[data-testid="judgement"]')),
    risk: rect(document.querySelector('[data-testid="risk-panel"]')),
    next: rect(document.querySelector('[data-testid="next-steps"]')),
    nextPosition: document.querySelector('[data-testid="next-steps"]')?.getBoundingClientRect() ? getComputedStyle(document.querySelector('[data-testid="next-steps"]')).position : null,
    nextHeight: Math.round(document.querySelector('[data-testid="next-steps"]')?.getBoundingClientRect().height ?? 0),
    whoFollows: rect(document.querySelector('[data-testid="who-follows"]')),
    factCells: [...document.querySelectorAll('[data-fact-cell]')].map((cell) => ({
      key: cell.getAttribute('data-fact-cell'),
      label: cell.querySelector('dt')?.textContent,
      value: cell.querySelector('dd')?.textContent,
      title: cell.querySelector('dd')?.getAttribute('title'),
    })),
    verdict: document.querySelector('[data-testid="decision-verdict"]')?.textContent,
    say: document.querySelector('[data-testid="decision-say"]')?.textContent,
    nums: document.querySelector('[data-testid="fit-nums"]')?.textContent,
    basis: document.querySelector('[data-testid="fit-basis"]')?.textContent ?? null,
    riskRows: [...document.querySelectorAll('[data-risk] p')].map((p) => p.textContent),
    who: [...document.querySelectorAll('[data-who]')].map((row) => `${row.querySelector('dt')?.textContent}: ${row.querySelector('dd')?.textContent}`),
    nextButtons: [...document.querySelectorAll('[data-testid="next-steps"] button')].map((b) => ({ text: b.textContent?.trim(), disabled: b.disabled })),
    nextReason: document.querySelector('[data-testid="next-reason"]')?.textContent ?? null,
  };
});

await resize(1440, 900);
const item = await openTender();
await scrollTop();
const first1440 = await measureFirstScreen();
await page.screenshot({ path: join(outDir, '01-first-screen-1440.png') });

// ② 二屏：点右栏「招标原文」抄近路（读 /document）
await page.locator('[data-shortcut="original"]').click();
await page.waitForTimeout(6000);
const original = await page.evaluate(() => {
  const body = document.querySelector('[data-testid="document-body"]');
  const panel = document.getElementById('radar-panel-original');
  return {
    shape: body?.getAttribute('data-shape') ?? null,
    groups: [...(panel?.querySelectorAll('[data-doc-group]') ?? [])].map((group) => ({
      kind: group.getAttribute('data-doc-group'),
      header: group.querySelector('h4')?.textContent ?? '',
      blocks: group.querySelectorAll('p').length,
    })),
    firstText: (panel?.querySelector('[data-doc-group] p')?.textContent ?? '').slice(0, 120),
    scopeNotes: [...(panel?.querySelectorAll('[data-testid="document-scope"] li') ?? [])].map((li) => li.textContent),
    textLength: (panel?.innerText ?? '').length,
    empty: Boolean(panel?.querySelector('[data-testid="original-empty"]')),
  };
});
await page.screenshot({ path: join(outDir, '02-original-structured-1440.png') });

// ③ 同类中标（读 /similar；首屏已加载一页）
await page.locator('[data-shortcut="cases"]').click();
await page.waitForTimeout(4000);
const cases = await page.evaluate(() => {
  const panel = document.getElementById('radar-panel-cases');
  const text = panel?.innerText ?? '';
  const cards = panel?.querySelectorAll('[data-testid="case-card"]') ?? [];
  return {
    caption: panel?.querySelector('[data-testid="cases-caption"]')?.textContent ?? null,
    latest: panel?.querySelector('[data-testid="cases-latest"]')?.textContent ?? null,
    cards: cards.length,
    firstCard: cards[0]?.querySelector('.case-title')?.textContent ?? null,
    firstWinner: cards[0]?.querySelector('[data-testid="case-winner"]')?.textContent ?? null,
    unavailable: Boolean(panel?.querySelector('[data-testid="cases-unavailable"]')),
    emptyState: Boolean(panel?.querySelector('[data-testid="cases-empty"]')),
    hasWindowWords: /近 ?[0-9] ?个月|近一年|本季度|今年以来/.test(text),
  };
});
await page.locator('#radar-panel-cases').scrollIntoViewIfNeeded();
await page.screenshot({ path: join(outDir, '03-cases-1440.png') });

// ④ 窄形态：底部常驻条高度（目标 ≤110px）
await resize(1024, 768);
await scrollTop();
const first1024 = await measureFirstScreen();
await page.screenshot({ path: join(outDir, '04-first-screen-1024.png') });

// 只读证据：本次会话窗口里平台请求的方法与路径（写动作会出现在这里）。
const requests = existsSync(logPath)
  ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    // 平台层是 platform_request，雷达连接层是 external_request；两边都收，写动作（非 GET）会浮出来。
    try { const entry = JSON.parse(line); const ctx = entry.ctx ?? {}; return entry.ts >= startedAt && typeof ctx.method === 'string' ? [{ ts: entry.ts, service: ctx.service ?? 'platform', method: ctx.method, path: ctx.path, status: ctx.status }] : []; } catch { return []; }
  })
  : [];
const writes = requests.filter((entry) => entry.method !== 'GET');

writeFileSync(join(outDir, 'live.json'), JSON.stringify({ startedAt, platformStatus, item, wantId: WANT_ID.slice(0, 8), first1440, first1024, original, cases, requests, writes }, null, 1));
console.log(JSON.stringify({ platformStatus, item, first1440, first1024: { nextHeight: first1024.nextHeight, nextPosition: first1024.nextPosition, horizontalOverflow: first1024.horizontalOverflow, viewport: first1024.viewport }, original: { shape: original.shape, groups: original.groups, empty: original.empty, textLength: original.textLength }, cases, requests: requests.length, writes }, null, 1));
await app.close();
console.log('done');
