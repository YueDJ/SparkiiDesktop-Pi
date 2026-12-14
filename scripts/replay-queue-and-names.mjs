// 真机渲染验证（**离线回放**）：真主进程 + 真 IPC + 真渲染 + dev 构建，只有「平台那一侧」是本地替身。
//
// 为什么是回放：平台 PR #58 还没部署，真平台回包里没有 queuePosition / etaSeconds / etaEstimated /
// followUp.ownerName / actorName。回包体是盘点抓到的真回包原文（radar-detail-inventory evidence/），
// **只注入这几个新字段**（值取契约示例：队位 3、预计 180 秒、估算中、名字「王工」），没有别的推导。
// 报告里必须写明：这是回放；部署后要在真机再验一次。
//
// 产物：docs/superpowers/reports/2026-12-16-queue-and-names/shots/
//   01-names-1440-light.png    认领人名字 + 时间线 actorName（只有名字，没有排队）
//   02-queue-1440-light.png    排队第 3 位 · 预计约 3 分钟 · 估算中
// 以及 measurements.json（DOM 里量到的文案 + 请求清单：写动作只到本地替身）。
import { _electron as electron } from 'file:///C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/queue-and-names/apps/desktop/node_modules/@playwright/test/index.mjs';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKSPACE = 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/queue-and-names';
const EVIDENCE = 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-detail-inventory/docs/superpowers/reports/2026-12-14-radar-detail-inventory/evidence';
const NAMED_ID = '1541667604bd494db900e0bf1440b5b8';
const ACTOR_ID = 'c9fae8f357bd4a20b21275bee9080393';
const outDir = process.argv[2] ?? join(WORKSPACE, 'docs/superpowers/reports/2026-12-16-queue-and-names/shots');
if (!outDir.replace(/\\/g, '/').toLowerCase().startsWith(WORKSPACE.toLowerCase())) throw new Error(`refusing to write outside the workspace: ${outDir}`);
mkdirSync(outDir, { recursive: true });

const read = (name) => JSON.parse(readFileSync(join(EVIDENCE, name), 'utf8'));
const rows = read('raw-tenders.json');
const usage = read('raw-usage.json').data;
const raw = read(`raw-${NAMED_ID}.json`);
const detail = raw.detail.data;
const timeline = raw.timeline.data;
// ── 唯一注入处：平台 PR #58 的五个字段（其余字节原样）──────────────────────────
const detailWithNames = {
  ...detail,
  followUp: { ...(detail.followUp ?? {}), status: 'following', ownerUserId: ACTOR_ID, ownerName: '王工', updatedAt: '2026-12-13T18:57:06+08:00' },
};
const timelineWithNames = timeline.map((event) => event.kind === 'claimed' && event.actor === ACTOR_ID ? { ...event, actorName: '王工' } : event);
// ────────────────────────────────────────────────────────────────────────────
const tenderById = new Map(rows.map((row) => [row.id, row]));

const REPLAY_ANALYSIS = 'replay-queue-0001';
const queuedStatus = () => ({
  analysisId: REPLAY_ANALYSIS, tenderId: NAMED_ID, status: 'queued', stage: 'queued', progress: 85,
  updatedAt: new Date().toISOString(), queuePosition: 3, etaSeconds: 180, etaEstimated: true,
});

const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const PORT = Number(process.env.REPLAY_PORT ?? 0);
let origin = '';
const requests = [];
const json = (res, body, status = 200) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-request-id': `replay-${Date.now()}`, 'content-length': Buffer.byteLength(text) });
  res.end(text);
};
const envelope = (res, data) => json(res, { code: 0, data });
const server = createServer((req, res) => {
  const url = new URL(req.url, origin || 'http://127.0.0.1');
  const path = decodeURIComponent(url.pathname);
  requests.push(`${req.method} ${path}`);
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
  if (path === `/v1/analyses/${REPLAY_ANALYSIS}`) return json(res, { error: { code: 'NOT_FOUND' } }, 404);
  if (path === `/v1/analyses/${REPLAY_ANALYSIS}/status`) return json(res, queuedStatus());
  if (path === `/v1/analyses/${REPLAY_ANALYSIS}/events`) {
    // 一条 queued 事件后保持连接：回放只需要这一帧，不模拟完成。
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-request-id': 'replay-sse' });
    res.write(`id: 1\nevent: status\ndata: ${JSON.stringify(queuedStatus())}\n\n`);
    return undefined;
  }
  const tender = /^\/v1\/tenders\/([^/]+)(\/.*)?$/.exec(path);
  if (tender) {
    const id = tender[1];
    const rest = tender[2] ?? '';
    if (rest === '' && req.method === 'GET') {
      if (!tenderById.has(id)) return json(res, { error: { code: 'NOT_FOUND' } }, 404);
      return json(res, id === NAMED_ID ? detailWithNames : detail);
    }
    if (rest === '/timeline') return json(res, id === NAMED_ID ? timelineWithNames : []);
    if (rest === '/document') return json(res, { tenderId: id, pages: [], status: 'missing' });
    if (rest === '/similar') return json(res, { items: [], page: { hasMore: false } });
    if (rest === '/attachments') return json(res, []);
    if (rest === '/analyses' && req.method === 'POST') return json(res, {
      analysisId: REPLAY_ANALYSIS, tenderId: id, tenderVersion: 1, status: 'queued', cached: false,
      etaSeconds: 180, estimatedTokens: 1000, estimatedCost: 2, visibility: 'team',
    });
  }
  return json(res, { error: { code: 'NOT_FOUND' } }, 404);
});
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
origin = `http://127.0.0.1:${server.address().port}`;

const scratch = join(WORKSPACE, '_replay-scratch', 'queue-and-names');
for (const dir of [join(scratch, 'data'), join(scratch, 'user-data')]) {
  if (!dir.replace(/\\/g, '/').toLowerCase().startsWith(WORKSPACE.toLowerCase())) throw new Error(`refusing to write outside the workspace: ${dir}`);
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

await app.evaluate(({ BrowserWindow }) => {
  const win = BrowserWindow.getAllWindows()[0];
  win.setContentSize(1440, 900);
});
await page.evaluate(() => { localStorage.setItem('sparkii-theme', 'light'); document.documentElement.classList.remove('dark'); });
await page.waitForTimeout(900);

async function openTender(id) {
  if (await page.locator('.table-scroll').count() === 0) { await page.getByRole('button', { name: /返回列表/ }).first().click(); await page.waitForTimeout(1200); }
  const title = (id === NAMED_ID ? detailWithNames : tenderById.get(id)).title;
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

const measurements = {};
await openTender(NAMED_ID);
const scrollTop = async () => { await page.evaluate(() => { for (const node of [document.querySelector('.report-pane'), document.querySelector('.radar-content')]) if (node) node.scrollTop = 0; window.scrollTo(0, 0); }); await page.waitForTimeout(400); };

// ── 01 只有名字：认领人 = 王工（谁在跟）────────────────────────────
await scrollTop();
measurements.names = await page.evaluate(() => {
  const claim = document.querySelector('[data-who="claim"]');
  return {
    claimRow: claim?.textContent?.trim(),
    claimTitle: claim?.getAttribute('title'),
    bodyHasUuid: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(document.body.textContent ?? ''),
  };
});
await page.screenshot({ path: join(outDir, '01-names-1440-light.png') });
// 时间线里的 actorName 不在这屏（二屏的折叠区），单独量一次写进 measurements.json。
await page.locator('[data-testid="team-timeline-fold"] summary').click();
await page.waitForTimeout(700);
measurements.timelineNames = await page.evaluate(() => [...document.querySelectorAll('[data-testid="change-title"]')].map((node) => ({ text: node.textContent?.trim(), title: node.getAttribute('title') })));
await scrollTop();

// ── 02 排队第 3 位 · 预计约 3 分钟 · 估算中（回放注入的 queued 回包）─────────────
await page.locator('[data-testid="generate-detail"]').click();
await page.waitForTimeout(800);
const modalText = await page.evaluate(() => document.querySelector('.modal')?.textContent?.trim().replace(/\s+/g, ' ') ?? null);
await page.locator('.modal-foot').getByRole('button', { name: '确认并生成' }).click();
await page.waitForTimeout(3000);
// 进度卡在二屏的「团队详评」面板里：滚到它，不要只量不拍。
await page.locator('.progress-card').scrollIntoViewIfNeeded();
await page.waitForTimeout(600);
measurements.queue = await page.evaluate(() => {
  const card = document.querySelector('.progress-card');
  return {
    progressCard: card?.textContent?.trim().replace(/\s+/g, ' ') ?? null,
    heading: card?.querySelector('h2')?.textContent,
    timing: document.querySelector('[data-testid="progress-timing"]')?.textContent?.trim().replace(/\s+/g, ' ') ?? null,
    estimated: document.querySelector('[data-testid="eta-estimated"]')?.textContent?.trim() ?? null,
    queuePosition: document.querySelector('[data-testid="progress-timing"]')?.getAttribute('data-queue-position') ?? null,
    etaMinutes: document.querySelector('[data-testid="progress-timing"]')?.getAttribute('data-eta-minutes') ?? null,
    steps: [...document.querySelectorAll('.progress-steps .step')].map((node) => ({ text: node.textContent?.trim(), done: node.classList.contains('done') })),    percentBadge: [...document.querySelectorAll('.progress-head .badge')].map((node) => node.textContent?.trim()),
    progressBar: document.querySelectorAll('.progress-bar').length,
    emptyShells: ['null', 'undefined', 'NaN', '排队第 位'].filter((needle) => (document.body.textContent ?? '').includes(needle)),
  };
});
await page.screenshot({ path: join(outDir, '02-queue-1440-light.png') });

writeFileSync(join(outDir, 'measurements.json'), JSON.stringify({ note: '离线回放（本地替身）；平台 PR #58 未部署', modalText, requests, measurements }, null, 1));
console.log(JSON.stringify({ modalText, measurements }, null, 1));
console.log('requests', requests.join('\n'));
await app.close();
server.close();
console.log('done');
