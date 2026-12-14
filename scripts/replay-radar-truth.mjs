// 真机渲染验证（离线回放）：用**盘点报告里抓到的平台真实回包**当数据源，起一个本地
// 同源仿平台（/api/v1/client/* + /v1/*），让真实 Electron 主进程 + 构建产物走完整链路。
//
// 为什么不用线上平台：本机这份数据副本的平台票已失效（platformStatus.state = loggedOut），
// 没有可用账号；回放仍然跑真实主进程、真实 IPC、真实渲染，只有“平台那一侧”是本地替身，
// 回包体是 evidence/*.json 的原文。
//
// 只读：不生成详评、不认领、不改状态。
import { _electron as electron } from 'file:///C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-truth-batch/apps/desktop/node_modules/@playwright/test/index.mjs';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const evidence = process.env.EVIDENCE_DIR ?? 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-detail-inventory/docs/superpowers/reports/2026-12-14-radar-detail-inventory/evidence';
const outDir = process.argv[2];
if (!outDir) throw new Error('usage: node scripts/replay-radar-truth.mjs <outDir>');
mkdirSync(outDir, { recursive: true });
const read = (name) => JSON.parse(readFileSync(join(evidence, name), 'utf8'));

const rows = read('raw-tenders.json');
const usage = read('raw-usage.json').data;
const analysis = read('raw-analysis-215d6be2ea07426db27a4e809340ec2a.json').data;
const scanTimeline = read('scan-timeline.json');
const captured = {};
for (const name of ['raw-1541667604bd494db900e0bf1440b5b8.json', 'raw-339c7dc264bc4ea8b2035029d42482f7.json',
  'raw-9009d713485046e6856ab17cba92c684.json', 'raw-cc3ef8f5f931426da1233539783bc103.json',
  'raw-d598db3380ca40dc93b41baa1b1ec513.json', 'raw-fa3b9b1ffad44bd0bbff62174496c58c.json']) {
  const raw = read(name);
  if (raw.detail?.ok) captured[raw.id] = captured[raw.id] ?? {};
  captured[raw.id] = {
    detail: raw.detail?.ok ? raw.detail.data : undefined,
    document: raw.doc?.ok ? raw.doc.data : undefined,
    timeline: raw.timeline?.ok ? raw.timeline.data : undefined,
    similar: raw.similar?.ok ? raw.similar.data : undefined,
  };
}
// 时间线 / 版本：raw-* 没抓到的那 78 条用 scan-timeline.json（同一批 GET 的裁剪记录）。
const scanById = new Map(Object.values(scanTimeline).map((entry) => [entry.id, entry]));
const tenderById = new Map(rows.map((row) => [row.id, row]));

function detailOf(id) {
  const base = captured[id]?.detail ?? tenderById.get(id);
  if (!base) return null;
  const scan = scanById.get(id);
  return {
    ...base,
    versions: scan?.versions ?? base.versions ?? [],
    timeline: undefined,
  };
}

function timelineOf(id) {
  return captured[id]?.timeline ?? scanById.get(id)?.timeline ?? [];
}

function documentOf(id) {
  return captured[id]?.document ?? { tenderId: id, pages: [], status: 'missing' };
}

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
  const tender = /^\/v1\/tenders\/([^/]+)(\/.*)?$/.exec(path);
  if (tender) {
    const id = tender[1];
    const rest = tender[2] ?? '';
    if (rest === '') return detailOf(id) ? json(res, detailOf(id)) : json(res, { error: { code: 'NOT_FOUND' } }, 404);
    if (rest === '/timeline') return json(res, timelineOf(id));
    if (rest === '/document') return json(res, documentOf(id));
    if (rest === '/similar') return json(res, captured[id]?.similar ?? []);
    if (rest === '/attachments') return json(res, []);
  }
  const analysisMatch = /^\/v1\/analyses\/([^/]+)(\/status|\/events)?$/.exec(path);
  if (analysisMatch) {
    if (analysisMatch[1] === analysis.analysisId) return json(res, analysis);
    return json(res, { error: { code: 'NOT_FOUND' } }, 404);
  }
  json(res, { error: { code: 'NOT_FOUND' } }, 404);
});
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
origin = `http://127.0.0.1:${server.address().port}`;

// 数据目录：最小 settings.json，平台地址指向本地仿平台（登录会写托管标记与票）。
const dataDir = process.env.REPLAY_DATA_DIR;
mkdirSync(dataDir, { recursive: true });
writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ platform: { baseUrl: origin, email: 'replay@local.test', skippedLoginAt: new Date().toISOString() } }, null, 1));

const app = await electron.launch({
  args: ['.', `--user-data-dir=${process.env.REPLAY_USER_DATA_DIR}`],
  cwd: 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-truth-batch/apps/desktop',
  env: {
    ...process.env,
    SPARKII_DATA_DIR: dataDir,
    SPARKII_AUDIT_RETENTION: 'off',
    SPARKII_RELEASE_KEYS_FILE: process.env.SPARKII_RELEASE_KEYS_FILE,
  },
});
const page = await app.firstWindow();
await page.waitForLoadState('domcontentloaded');
await page.waitForFunction(() => Boolean(window.sparkii?.platformLogin), undefined, { timeout: 60_000 });
await page.waitForTimeout(1500);
const login = await page.evaluate(async (baseUrl) => window.sparkii.platformLogin({ baseUrl, email: 'replay@local.test', password: 'replay', remember: true }), origin);
console.log('login', JSON.stringify(login));
await page.waitForFunction(() => window.sparkii.platformStatus && window.sparkii.platformStatus(), undefined, { timeout: 60_000 });
await page.waitForTimeout(6000);
// 进入招标雷达工作区（与用户点侧栏一样）。
await page.getByRole('button', { name: '招标雷达' }).first().click().catch(async () => { await page.getByText('招标雷达', { exact: true }).first().click(); });
await page.waitForTimeout(6000);
const bodyText = await page.evaluate(() => document.body.innerText);
writeFileSync(join(outDir, 'body-after-login.txt'), bodyText);
await page.screenshot({ path: join(outDir, '00-after-login.png') });
console.log('body:', bodyText.slice(0, 800));
const status = await page.evaluate(async () => window.sparkii.platformStatus());
console.log('platform', JSON.stringify({ state: status.state, features: status.features, baseUrl: status.baseUrl }));
writeFileSync(join(outDir, 'platform-status.json'), JSON.stringify(status, null, 1));
const shot = async (name, fullPage = false) => { await page.screenshot({ path: join(outDir, name), fullPage }); console.log('shot', name); };

/** 打开某条商机（列表里按标题点，跟用户操作同一条路径）。 */
async function openTender(id) {
  const detail = detailOf(id);
  // 84 条是虚拟列表：滚动到标题出现（与用户滚列表同一条路径），再点行。
  const row = page.locator('.opportunity-title').filter({ hasText: detail.title }).first();
  const scroller = page.locator('.table-scroll').first();
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  for (let i = 0; i < 60 && !(await row.count()); i += 1) {
    await scroller.evaluate((el) => { el.scrollTop += 600; });
    await page.waitForTimeout(150);
  }
  await row.click();
  await page.waitForTimeout(3000);
}

// 1) 失败态：c5c89705（真机 timeline: 生成detail分析 failed）
await openTender('c5c89705faf04ad0ba76e42fe117c436');
await shot('01-c5c89705-first-screen.png');
const failure = await page.getByTestId('analysis-failure').first().textContent().catch(() => null);
console.log('analysis-failure:', failure);
await page.getByTestId('analysis-failure').first().scrollIntoViewIfNeeded().catch(() => undefined);
await shot('02-c5c89705-team-failure.png');
await page.getByTestId('team-timeline-fold').locator('summary').click();
await page.waitForTimeout(600);
await page.getByTestId('team-timeline-fold').scrollIntoViewIfNeeded();
await shot('03-c5c89705-timeline.png');
const timelineText = await page.getByTestId('change-feed').innerText();
writeFileSync(join(outDir, 'timeline-c5c89705.txt'), timelineText);
console.log('timeline(c5c89705) >>\n' + timelineText);

// 2) 正常商机的时间线：1541667604（真机有 claimed + quick 分析，时间都是平台给的）
await page.getByRole('button', { name: '返回列表' }).click();
await page.waitForTimeout(1200);
await openTender('1541667604bd494db900e0bf1440b5b8');
await shot('04-1541667604-first-screen.png');
await page.getByTestId('team-timeline-fold').locator('summary').click();
await page.waitForTimeout(600);
await page.getByTestId('team-timeline-fold').scrollIntoViewIfNeeded();
await shot('05-1541667604-timeline.png');
const timeline2 = await page.getByTestId('change-feed').innerText();
writeFileSync(join(outDir, 'timeline-1541667604.txt'), timeline2);
console.log('timeline(1541667604) >>\n' + timeline2);
console.log('claim title attr:', await page.getByTestId('change-title').filter({ hasText: '认领' }).first().getAttribute('title'));

// 3) 首屏：维度分 + 谁在跟 + 截止人话（fa3b9b1f 有平台真实详评与原文）
await page.getByRole('button', { name: '返回列表' }).click();
await page.waitForTimeout(1200);
await openTender('fa3b9b1ffad44bd0bbff62174496c58c');
await shot('06-fa3b9b1f-first-screen.png');
await page.getByTestId('fit-dims').scrollIntoViewIfNeeded();
await shot('07-fa3b9b1f-fit-dims.png');
console.log('dims >>\n' + await page.getByTestId('fit-dims').innerText().catch(() => '(no dims)'));
console.log('who-follows >>\n' + await page.getByTestId('who-follows').innerText().catch(() => '(none)'));
console.log('deadline:', await page.getByTestId('deadline-copy').innerText(), '| title=', await page.getByTestId('deadline-copy').getAttribute('title'));


await app.close();
server.close();
console.log('done');
