// 真机渲染验证（离线回放）：**真主进程 + 真 IPC + 真渲染**，只有「平台那一侧」是本地替身。
//
// 为什么回放：本机平台票已过期（盘点报告 §一），不能再登录真账号。回包体是盘点抓到的**真回包原文**；
// 唯一推导处：`fa3b9b1f` 的详情里补上 `analysisSummary`（指向真机生成的那份 `215d6be2…` 详评），
// 因为捕获详情时这一步还没发生。报告里必须写明这一条。
//
// 产物：docs/superpowers/reports/2026-12-15-radar-detail-ia/shots/
//   01-full-1440-light.png / 02-missing-1440-light.png / 03-full-1024-light.png / 04-full-1440-dark.png
// 以及 measurements.json（首屏 y 坐标、横向滚动、底部条与正文的关系）。
import { _electron as electron } from 'file:///C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-detail-ia/apps/desktop/node_modules/@playwright/test/index.mjs';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKSPACE = 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-detail-ia';
const EVIDENCE = 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-detail-inventory/docs/superpowers/reports/2026-12-14-radar-detail-inventory/evidence';
const SIMILAR_CAPTURE = 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/doc-shape-adapt/docs/superpowers/reports/2026-12-13-wave3-live-evidence/similar-179cdc0a.body.json';
const FULL_ID = 'fa3b9b1ffad44bd0bbff62174496c58c';
const GAP_ID = '1541667604bd494db900e0bf1440b5b8';
const outDir = process.argv[2] ?? join(WORKSPACE, 'docs/superpowers/reports/2026-12-15-radar-detail-ia/shots');
if (!outDir.replace(/\\/g, '/').toLowerCase().startsWith(WORKSPACE.toLowerCase())) throw new Error(`refusing to write outside the workspace: ${outDir}`);
mkdirSync(outDir, { recursive: true });

const read = (name) => JSON.parse(readFileSync(join(EVIDENCE, name), 'utf8'));
const rows = read('raw-tenders.json');
const usage = read('raw-usage.json').data;
const similarCapture = JSON.parse(readFileSync(SIMILAR_CAPTURE, 'utf8'));
const captured = {};
for (const name of ['raw-1541667604bd494db900e0bf1440b5b8.json', 'raw-339c7dc264bc4ea8b2035029d42482f7.json',
  'raw-9009d713485046e6856ab17cba92c684.json', 'raw-cc3ef8f5f931426da1233539783bc103.json',
  'raw-d598db3380ca40dc93b41baa1b1ec513.json', 'raw-fa3b9b1ffad44bd0bbff62174496c58c.json']) {
  const raw = read(name);
  captured[raw.id] = {
    detail: raw.detail?.ok ? raw.detail.data : undefined,
    document: raw.doc?.ok ? raw.doc.data : undefined,
    timeline: raw.timeline?.ok ? raw.timeline.data : undefined,
  };
}
// 推导夹具：真机在抓详情之后才生成这份详评（`raw-analysis-215d6be2….json` 是真回包）。
const REAL_ANALYSIS = read('raw-analysis-215d6be2ea07426db27a4e809340ec2a.json').report.data;
captured[FULL_ID].detail = { ...captured[FULL_ID].detail, analysisSummary: { analysisId: REAL_ANALYSIS.analysisId, version: REAL_ANALYSIS.version, partial: REAL_ANALYSIS.partial === true } };
const tenderById = new Map(rows.map((row) => [row.id, row]));

const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const PORT = Number(process.env.REPLAY_PORT ?? 0);
let origin = '';
const json = (res, body, status = 200) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-request-id': `replay-${Date.now()}`, 'content-length': Buffer.byteLength(text) });
  res.end(text);
};
const envelope = (res, data) => json(res, { code: 0, data });
const server = createServer((req, res) => {
  const url = new URL(req.url, origin || 'http://127.0.0.1');
  const path = decodeURIComponent(url.pathname);
  if (path.startsWith('/api/v1/')) {
    if (path === '/api/v1/client/login/public_key') return json(res, { pem });
    if (path === '/api/v1/client/login') return envelope(res, {
      token: 'replay-ticket', session_id: 'replay-session', expires_at: '2027-01-01T00:00:00Z',
      user: { id: 'replay-user', email: 'replay@local.test', display_name: '回放账号' },
    });
    if (path === '/api/v1/client/bootstrap') return envelope(res, {
      contract_version: '2026-11', server: { base_url: origin, api_prefix: '/api/v1', radar_prefix: '/v1' },
      user: { id: 'replay-user', email: 'replay@local.test', display_name: '回放账号', roles: ['sales'] },
      tenant: { features: { tenderRadar: true }, knowledge_datasets: [] },
      session: { session_id: 'replay-session', expires_at: '2027-01-01T00:00:00Z' }, policy: {},
    });
    return json(res, { code: 4, data: { reason: 'not_supported' } }, 404);
  }
  if (path === '/v1/me') return json(res, { userId: 'replay-user', displayName: '回放账号', tenantId: 'replay', roles: ['sales'], permissions: [] });
  if (path === '/v1/usage') return json(res, usage);
  if (path === '/v1/news') return json(res, []);
  if (path === '/v1/sources/health') return json(res, []);
  if (path === '/v1/digest') return json(res, { generatedAt: new Date().toISOString(), newTenders: [], strongMatches: [], deadlineSoon: [], analyzed: [] });
  if (path === '/v1/tenders') return json(res, { items: rows, page: { hasMore: false, total: rows.length } });
  const analysis = /^\/v1\/analyses\/([^/]+)(\/.*)?$/.exec(path);
  if (analysis) {
    if (analysis[1] !== REAL_ANALYSIS.analysisId) return json(res, { error: { code: 'NOT_FOUND' } }, 404);
    if ((analysis[2] ?? '') === '') return json(res, REAL_ANALYSIS);
    return json(res, { error: { code: 'NOT_FOUND' } }, 404);
  }
  const tender = /^\/v1\/tenders\/([^/]+)(\/.*)?$/.exec(path);
  if (tender) {
    const id = tender[1];
    const rest = tender[2] ?? '';
    if (rest === '') return tenderById.has(id) ? json(res, captured[id]?.detail ?? tenderById.get(id)) : json(res, { error: { code: 'NOT_FOUND' } }, 404);
    if (rest === '/timeline') return json(res, captured[id]?.timeline ?? []);
    if (rest === '/document') return json(res, captured[id]?.document ?? { tenderId: id, pages: [], status: 'missing' });
    if (rest === '/similar') return json(res, similarCapture);
    if (rest === '/attachments') return json(res, []);
  }
  json(res, { error: { code: 'NOT_FOUND' } }, 404);
});
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
origin = `http://127.0.0.1:${server.address().port}`;

const scratch = join(WORKSPACE, '_replay-scratch', 'decision-ia');
for (const dir of [join(scratch, 'data'), join(scratch, 'user-data')]) {
  const normalized = dir.replace(/\\/g, '/').toLowerCase();
  if (!normalized.startsWith(WORKSPACE.toLowerCase())) throw new Error(`refusing to write outside the workspace: ${dir}`);
  mkdirSync(dir, { recursive: true });
}
const dataDir = join(scratch, 'data');
writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ platform: { baseUrl: origin, email: 'replay@local.test', skippedLoginAt: new Date().toISOString() } }, null, 1));

const app = await electron.launch({
  args: ['.', `--user-data-dir=${join(scratch, 'user-data')}`],
  cwd: join(WORKSPACE, 'apps/desktop'),
  env: { ...process.env, SPARKII_DATA_DIR: dataDir, SPARKII_AUDIT_RETENTION: 'off' },
});
const page = await app.firstWindow();
await page.waitForLoadState('domcontentloaded');
await page.waitForFunction(() => Boolean(window.sparkii?.platformLogin), undefined, { timeout: 60_000 });
await page.waitForTimeout(1500);
console.log('login', JSON.stringify(await page.evaluate(async (baseUrl) => window.sparkii.platformLogin({ baseUrl, email: 'replay@local.test', password: 'replay', remember: true }), origin)));
await page.waitForTimeout(6000);
await page.getByRole('button', { name: '招标雷达' }).first().click().catch(async () => { await page.getByText('招标雷达', { exact: true }).first().click(); });
await page.waitForTimeout(6000);

const resize = async (width, height) => {
  await app.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setContentSize(size.width, size.height);
  }, { width, height });
  await page.waitForTimeout(900);
};
const setTheme = async (theme) => {
  await page.evaluate((next) => {
    localStorage.setItem('sparkii-theme', next);
    document.documentElement.classList.toggle('dark', next === 'dark');
  }, theme);
  await page.waitForTimeout(400);
};
const scrollTop = async () => { await page.evaluate(() => { for (const node of [document.querySelector('.report-pane'), document.querySelector('.radar-content')]) { if (node) node.scrollTop = 0; } window.scrollTo(0, 0); }); await page.waitForTimeout(400); };

async function openTender(id) {
  // 从详情回列表再开下一条：详情页没有列表滚动容器。
  if (await page.locator('.table-scroll').count() === 0) { await page.getByRole('button', { name: /返回列表/ }).first().click(); await page.waitForTimeout(1200); }
  const title = (captured[id]?.detail ?? tenderById.get(id)).title;
  const row = page.locator('.opportunity-title').filter({ hasText: title }).first();
  const scroller = page.locator('.table-scroll').first();
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  for (let i = 0; i < 120 && !(await row.count()); i += 1) {
    await scroller.evaluate((el) => { el.scrollTop += 600; });
    await page.waitForTimeout(120);
  }
  await row.click();
  await page.waitForTimeout(3500);
}

async function measure() {
  return page.evaluate(() => {
    const pane = document.querySelector('.report-pane');
    const wrap = document.querySelector('.report-wrap');
    const rect = (node) => { const r = node?.getBoundingClientRect(); return r ? { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) } : null; };
    const bar = document.querySelector('[data-testid="next-steps"]');
    const barStyle = bar ? getComputedStyle(bar) : null;
    const factStrip = document.querySelector('[data-testid="fact-strip"]');
    const judgement = document.querySelector('[data-testid="judgement"]');
    const risk = document.querySelector('[data-testid="risk-panel"]');
    const who = document.querySelector('[data-testid="who-follows"]');
    return {
      viewport: { width: innerWidth, height: innerHeight },
      horizontalOverflow: pane ? pane.scrollWidth - pane.clientWidth : null,
      documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      factStrip: rect(factStrip),
      judgement: rect(judgement),
      risk: rect(risk),
      whoFollows: rect(who),
      bar: rect(bar),
      barPosition: barStyle?.position,
      contentPaddingBottom: wrap ? getComputedStyle(wrap).paddingBottom : null,
      nextStepButtons: [...document.querySelectorAll('[data-testid="next-steps"] button')].map((b) => b.textContent?.trim()),
      generateButtons: [...document.querySelectorAll('button')].filter((b) => /生成.*详评/.test(b.textContent ?? '')).length,
      claimButtons: [...document.querySelectorAll('button')].filter((b) => /认领并跟进|取消认领/.test(b.textContent ?? '')).length,
      exportButtons: [...document.querySelectorAll('button')].filter((b) => /导出简报/.test(b.textContent ?? '')).length,
      bottomBarOccludes: (() => {
        if (!wrap || !bar) return null;
        // 详情页真正的滚动容器是 .radar-content（.report-pane 高度随内容）；两者都推到底。
        for (const node of [pane, document.querySelector('.radar-content')]) { if (node) node.scrollTop = node.scrollHeight; }
        const last = wrap?.lastElementChild;
        const lastRect = last?.getBoundingClientRect();
        const barRect = bar.getBoundingClientRect();
        return lastRect ? Math.round(lastRect.bottom - barRect.top) : null;
      })(),
      budget: document.querySelector('[data-fact-cell="budget"] dd')?.textContent,
      deadline: document.querySelector('[data-fact-cell="deadline"] dd')?.textContent,
      deadlineTitle: document.querySelector('[data-fact-cell="deadline"] dd')?.getAttribute('title'),
      score: document.querySelector('[data-fact-cell="score"] dd')?.textContent,
      riskRows: [...document.querySelectorAll('[data-risk] p')].map((p) => p.textContent),
      riskEmpty: document.querySelector('[data-testid="risk-empty"]')?.textContent ?? null,
      basisRows: [...document.querySelectorAll('[data-basis]')].map((li) => li.textContent),
      summaryLines: [...document.querySelectorAll('[data-testid="report-summary"] li')].map((li) => li.textContent),
      verdict: document.querySelector('[data-testid="decision-verdict"]')?.textContent,
      say: document.querySelector('[data-testid="decision-say"]')?.textContent,
      nums: document.querySelector('[data-testid="fit-nums"]')?.textContent,
    };
  });
}

const measurements = {};
console.log('buttons', await page.evaluate(() => [...document.querySelectorAll('button')].map((b) => b.textContent?.trim()).slice(0, 12)));
console.log("step: resize");
await resize(1440, 900);
await setTheme('light');
console.log("step: full");
await openTender(FULL_ID);
await scrollTop();
measurements.full1440 = await measure();
await scrollTop();
await page.screenshot({ path: join(outDir, '01-full-1440-light.png') });

await openTender(GAP_ID);
await page.getByRole('tab', { name: '招标原文' }).click();
await page.waitForTimeout(2500);
await scrollTop();
measurements.missing1440 = await measure();
await scrollTop();
await page.screenshot({ path: join(outDir, '02-missing-1440-light.png') });

await openTender(FULL_ID);
await resize(1024, 768);
await scrollTop();
measurements.full1024 = await measure();
await scrollTop();
await page.screenshot({ path: join(outDir, '03-full-1024-light.png') });

await resize(1440, 900);
await setTheme('dark');
await scrollTop();
measurements.full1440dark = await measure();
await scrollTop();
await page.screenshot({ path: join(outDir, '04-full-1440-dark.png') });


// ── 与设计稿并排 ────────────────────────────────────────────────
// 设计稿是 1440/1024 的两张高保真截图。这里用同一个 Electron 再开一个窗口加载对比页，
// 两边等比缩到同宽并排，差异（以及为什么差）写在报告的对照表里。
const DESIGN = 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-detail-decision/docs/superpowers/design/shots/2026-12-12-radar-detail';
const compareHtml = (left, right) => `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;background:#F2F3F5;font:13px system-ui,"Microsoft YaHei";color:#14161A}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:12px}
figure{margin:0;background:#fff;border:1px solid rgba(0,0,0,.14);border-radius:10px;overflow:hidden}
figcaption{padding:8px 12px;font-weight:600;border-bottom:1px solid rgba(0,0,0,.08)}
img{display:block;width:100%;height:auto}
</style></head><body><div class="row">
<figure><figcaption>设计稿 · 2026-12-12</figcaption><img src="file:///${left}"></figure>
<figure><figcaption>本批实现 · 2026-12-15（离线回放，真回包）</figcaption><img src="file:///${right}"></figure>
</div></body></html>`;

async function shootCompare(name, designShot, ourShot, size) {
  const html = join(WORKSPACE, '_replay-scratch', `${name}.html`);
  writeFileSync(html, compareHtml(`${DESIGN}/${designShot}`, join(outDir, ourShot).replace(/\\/g, '/')));
  await app.evaluate(async ({ BrowserWindow }, args) => {
    const win = new BrowserWindow({ width: args.width, height: args.height, show: false, backgroundColor: '#F2F3F5' });
    await win.loadURL(args.url);
  }, { width: size.width, height: size.height, url: `file:///${html.replace(/\\/g, '/')}` });
  const windows = app.windows();
  const compare = windows[windows.length - 1];
  await compare.waitForTimeout(700);
  await compare.screenshot({ path: join(outDir, name) });
  await app.evaluate(({ BrowserWindow }) => { const all = BrowserWindow.getAllWindows(); const last = all[all.length - 1]; if (last) last.destroy(); });
}

await shootCompare('compare-1440-full.png', 'detail-full-1440-light.png', '01-full-1440-light.png', { width: 1480, height: 560 });
await shootCompare('compare-1024-full.png', 'detail-full-1024-light.png', '03-full-1024-light.png', { width: 1060, height: 480 });

writeFileSync(join(outDir, 'measurements.json'), JSON.stringify(measurements, null, 1));
console.log(JSON.stringify(measurements, null, 1));
await app.close();
server.close();
console.log('done');
