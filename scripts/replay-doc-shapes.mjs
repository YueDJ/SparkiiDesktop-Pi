// 真机渲染验证（离线回放）：用**盘点报告抓到的平台真实回包**当数据源，起一个本地同源仿平台
// （`/api/v1/client/*` + `/v1/*`），让真实 Electron 主进程 + 构建产物走完整链路。
//
// 为什么要回放：本机数据副本的平台票已过期（`platformStatus.state = loggedOut`），没有可用账号。
// 回放仍然跑真实主进程、真实 IPC、真实渲染，只有「平台那一侧」是本地替身，回包体是真回包原文。
//
// 三种场景（`SCENARIO`）：
// - `new`：`/document` 用生产真回包（`pages[]` 带 `source`、`status`、`contentGaps`）；
// - `old`：同一份内容按**老形状**发（一页一条、没有 `source`/`status`/`contentGaps`，
//   见 contract-v1-detail-delivery.md §6「改变现有行为」第 1 条）。文本逐字来自真回包，
//   只是按旧 wire 形状重新切分 —— 这是**推导夹具**，不是抓包，报告里必须写明；
// - `quota`：真回包 + 契约 §14.2 的 `dailyAnalysis`（`used=limit=5`），验额度用完态。
//
// 只读：不生成详评、不认领、不改状态。
import { _electron as electron } from 'file:///C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/doc-shape-adapt/apps/desktop/node_modules/@playwright/test/index.mjs';
import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKSPACE = 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/doc-shape-adapt';
const EVIDENCE = 'C:/Users/YDJ/orca/workspaces/SparkiiDesktop-Pi/radar-detail-inventory/docs/superpowers/reports/2026-12-14-radar-detail-inventory/evidence';
const SIMILAR_CAPTURE = join(WORKSPACE, 'docs/superpowers/reports/2026-12-13-wave3-live-evidence/similar-179cdc0a.body.json');
const SCENARIO = process.env.SCENARIO ?? 'new';
const TENDER_ID = process.env.TENDER_ID ?? 'fa3b9b1ffad44bd0bbff62174496c58c';
const outDir = process.argv[2];
if (!outDir) throw new Error('usage: SCENARIO=new|old|quota node scripts/replay-doc-shapes.mjs <outDir>');
mkdirSync(outDir, { recursive: true });
const read = (name) => JSON.parse(readFileSync(join(EVIDENCE, name), 'utf8'));

const rows = read('raw-tenders.json');
const usage = read('raw-usage.json').data;
const similarCapture = JSON.parse(readFileSync(SIMILAR_CAPTURE, 'utf8'));
const captured = {};for (const name of ['raw-1541667604bd494db900e0bf1440b5b8.json', 'raw-339c7dc264bc4ea8b2035029d42482f7.json',
  'raw-9009d713485046e6856ab17cba92c684.json', 'raw-cc3ef8f5f931426da1233539783bc103.json',
  'raw-d598db3380ca40dc93b41baa1b1ec513.json', 'raw-fa3b9b1ffad44bd0bbff62174496c58c.json']) {
  const raw = read(name);
  captured[raw.id] = {
    detail: raw.detail?.ok ? raw.detail.data : undefined,
    document: raw.doc?.ok ? raw.doc.data : undefined,
    timeline: raw.timeline?.ok ? raw.timeline.data : undefined,
    similar: raw.similar?.ok ? raw.similar.data : undefined,
  };
}
const tenderById = new Map(rows.map((row) => [row.id, row]));

/**
 * 老形状：把同一份真回包的 chunk 按 `page` 合并成「一页一条」，并删掉 `source` / `status` /
 * `contentGaps` / `pageCount` / `pagesWithoutText` / `paragraph` / `ord`（那些都是本批新增，
 * 老服务端不发）。文本一个字符都不改。
 */
function toOldShape(document) {
  const byPage = new Map();
  for (const chunk of document.pages ?? []) {
    const key = chunk.page ?? 0;
    byPage.set(key, [...(byPage.get(key) ?? []), chunk.text]);
  }
  return {
    tenderId: document.tenderId,
    contentHash: document.contentHash,
    pages: [...byPage.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([page, texts]) => ({ page, text: texts.join('\n\n') })),
  };
}

function documentOf(id) {
  const fixture = process.env.DOC_FIXTURE
    ? JSON.parse(readFileSync(join(WORKSPACE, process.env.DOC_FIXTURE), 'utf8'))
    : null;
  const real = fixture && fixture.tenderId === id ? fixture : captured[id]?.document;
  if (!real) return { tenderId: id, pages: [], status: 'missing' };
  return SCENARIO === 'old' ? toOldShape(real) : real;
}

function usageOf() {
  if (SCENARIO !== 'quota') return usage;
  return { ...usage, dailyAnalysis: { used: 5, limit: 5, resetAt: '2026-12-15T00:00:00+08:00' } };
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
  if (path === '/v1/usage') return json(res, usageOf());
  if (path === '/v1/news') return json(res, []);
  if (path === '/v1/sources/health') return json(res, []);
  if (path === '/v1/digest') return json(res, { generatedAt: new Date().toISOString(), newTenders: [], strongMatches: [], deadlineSoon: [], analyzed: [] });
  if (path === '/v1/tenders') return json(res, { items: rows, page: { hasMore: false, total: rows.length } });
  const tender = /^\/v1\/tenders\/([^/]+)(\/.*)?$/.exec(path);
  if (tender) {
    const id = tender[1];
    const rest = tender[2] ?? '';
    if (rest === '') return tenderById.has(id) ? json(res, captured[id]?.detail ?? tenderById.get(id)) : json(res, { error: { code: 'NOT_FOUND' } }, 404);
    if (rest === '/timeline') return json(res, captured[id]?.timeline ?? []);
    if (rest === '/document') return json(res, documentOf(id));
    // 同类中标：真回包（20 条 + page.total=197），换一条商机查也一样回放这一页，报告里写明。
    if (rest === '/similar') return json(res, similarCapture);
    if (rest === '/attachments') return json(res, []);
  }
  json(res, { error: { code: 'NOT_FOUND' } }, 404);
});
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
origin = `http://127.0.0.1:${server.address().port}`;

const scratch = join(WORKSPACE, '_replay-scratch', SCENARIO);
// 写盘前断言：全部落在本工作区的临时目录里（不碰别的工作区/用户数据）。
for (const dir of [join(scratch, 'data'), join(scratch, 'user-data')]) {
  // join() 在本机是反斜杠，比较前统一成正斜杠（大小写不敏感在 Windows 上也一并抹平）。
  const normalized = dir.replace(/\\/g, '/').toLowerCase();
  const root = WORKSPACE.toLowerCase();
  if (!normalized.startsWith(root)) throw new Error(`refusing to write outside the workspace: ${dir}`);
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
const login = await page.evaluate(async (baseUrl) => window.sparkii.platformLogin({ baseUrl, email: 'replay@local.test', password: 'replay', remember: true }), origin);
console.log('login', JSON.stringify(login));
await page.waitForTimeout(6000);
await page.getByRole('button', { name: '招标雷达' }).first().click().catch(async () => { await page.getByText('招标雷达', { exact: true }).first().click(); });
await page.waitForTimeout(6000);
await page.screenshot({ path: join(outDir, '00-list.png') });

const detail = captured[TENDER_ID]?.detail ?? tenderById.get(TENDER_ID);
async function openTender(id) {
  const row = page.locator('.opportunity-title').filter({ hasText: (captured[id]?.detail ?? tenderById.get(id)).title }).first();
  const scroller = page.locator('.table-scroll').first();
  await scroller.evaluate((el) => { el.scrollTop = 0; });
  for (let i = 0; i < 80 && !(await row.count()); i += 1) {
    await scroller.evaluate((el) => { el.scrollTop += 600; });
    await page.waitForTimeout(150);
  }
  await row.click();
  await page.waitForTimeout(3000);
}

console.log('target', TENDER_ID, detail?.title);
await openTender(TENDER_ID);
await page.screenshot({ path: join(outDir, `01-detail-${SCENARIO}.png`) });

// ① 原文 tab：形状 + status + 缺口两句话
await page.getByRole('tab', { name: '招标原文' }).click();
await page.waitForTimeout(2500);
const shape = await page.getByTestId('document-body').first().getAttribute('data-shape').catch(() => null);
const emptyState = await page.getByTestId('original-empty').first().getAttribute('data-document-status').catch(() => null);
const docText = await page.locator('#radar-panel-original').innerText();
writeFileSync(join(outDir, `02-original-${SCENARIO}.txt`), `shape=${shape} status=${emptyState}\n\n${docText}`);
await page.locator('#radar-panel-original').scrollIntoViewIfNeeded();
await page.screenshot({ path: join(outDir, `02-original-${SCENARIO}.png`) });
console.log('document shape:', shape, 'empty-status:', emptyState);
console.log('groups:', await page.locator('#radar-panel-original [data-doc-group]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-doc-group') + ':' + (node.querySelector('h4')?.textContent ?? ''))).catch(() => []));
console.log('page-0 anywhere?', docText.includes('第 0 页'));

// ② 相似案例：条数 + 最近一家（真回包 page.total=197）
await page.getByRole('tab', { name: '相似案例' }).click();
await page.waitForTimeout(2500);
const caption = await page.getByTestId('cases-caption').first().innerText().catch(() => '(none)');
const latest = await page.getByTestId('cases-latest').first().innerText().catch(() => '(none)');
writeFileSync(join(outDir, `03-cases-${SCENARIO}.txt`), `caption=${caption}\nlatest=${latest}\ncards=${await page.getByTestId('case-card').count()}`);
console.log('cases:', caption, '|', latest, '| cards:', await page.getByTestId('case-card').count());
await page.locator('#radar-panel-cases').scrollIntoViewIfNeeded();
await page.screenshot({ path: join(outDir, `03-cases-${SCENARIO}.png`) });

// ③ 额度行 + 生成按钮
const quotaLine = await page.getByTestId('quota-line').first().innerText().catch(() => '(no quota line)');
const generate = page.getByTestId('generate-detail').first();
const disabled = await generate.isDisabled().catch(() => null);
const title = await generate.getAttribute('title').catch(() => null);
writeFileSync(join(outDir, `04-quota-${SCENARIO}.txt`), `line=${quotaLine}\ndisabled=${disabled}\ntitle=${title}`);
console.log('quota:', quotaLine, '| generate disabled:', disabled, '| title:', title);
await page.locator('.detail-actions').first().scrollIntoViewIfNeeded().catch(() => undefined);
await page.screenshot({ path: join(outDir, `04-quota-${SCENARIO}.png`) });

const status = await page.evaluate(async () => window.sparkii.platformStatus());
writeFileSync(join(outDir, `platform-status-${SCENARIO}.json`), JSON.stringify(status, null, 1));
await app.close();
server.close();
console.log('done', SCENARIO);
