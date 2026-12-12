// Owner-machine reproduction: a legacy tender-radar.json whose baseUrl is the platform's
// own cleartext origin (http://1.94.55.61), plus a legacy settings.rag. This is the exact
// state the owner's data dir was in: getConfig/supersede used to reject that file with
// "cleartext HTTP is allowed only for loopback/private development origins", so the radar
// surface never issued a single /v1 request.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, freshDataDir, launchApp, loginIfNeeded, openAccountDrawer, platformUrl, reportChecks, say, shot, status } from './lib.mjs';

const base = new URL(platformUrl).origin;
const dataDir = process.env.DATA_DIR || freshDataDir('owner-legacy');
say(`dataDir=${dataDir}`);
say(`platform origin=${base}`);

// Seed the pre-login state: a legacy local knowledge connection and a radar file pointing at
// the platform's public cleartext origin (with a stale token, as on the owner's machine).
mkdirSync(join(dataDir, 'external-services'), { recursive: true });
writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
  rag: {
    baseUrl: 'http://127.0.0.1:9380',
    similarityThreshold: 0.2,
    vectorSimilarityWeight: 0.3,
    bindings: [{ agentId: 'knowledge-qa', defaultDatasetId: 'bfb09d74ac2911f1a0d595ceebdf8481' }],
  },
}), 'utf8');
writeFileSync(join(dataDir, 'external-services', 'tender-radar.json'), JSON.stringify({
  mode: 'live',
  baseUrl: base,
  tokenOrigin: base,
  tokenEncrypted: 'stale-token',
}), 'utf8');

const { app, page } = await launchApp(dataDir);
const settled = await loginIfNeeded(page);
check('logged in (live)', settled?.state === 'live', settled?.state);
await page.waitForTimeout(1500);

// 1) The legacy transaction must now read the public cleartext file, write the marker and
//    disable the old config instead of logging "legacy superseded failed".
const settings = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
const radarFile = join(dataDir, 'external-services', 'tender-radar.json');
const radarConfig = JSON.parse(readFileSync(radarFile, 'utf8'));
say('settings.legacy:', JSON.stringify(settings.legacy));
say('radar config:', JSON.stringify({ mode: radarConfig.mode, superseded: radarConfig.superseded, baseUrl: radarConfig.baseUrl }));
check('supersededAt written despite the public cleartext file', Boolean(settings.legacy?.supersededAt), JSON.stringify(settings.legacy));
check('legacy radar file disabled', radarConfig.mode === 'disabled' && radarConfig.superseded === true, radarConfig.mode);

// 2) The radar surface must issue real /v1 requests to the platform and get data back.
await page.getByTestId('agent-card-tender-radar').click({ timeout: 20000 }).catch(async () => {
  const cards = await page.locator('[data-testid^=agent-card]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-testid')));
  say('radar card missing; cards:', cards.join(','));
});
await page.waitForTimeout(8000);
await shot(page, '18-owner-legacy-radar');
const diagnostics = await page.evaluate(() => window.sparkii.diagnostics());
const audit = String(diagnostics.audit || '');
const logs = String(diagnostics.logs || '');
const requests = audit.split('\n').filter((line) => line.includes('"action":"connector.request"'));
const completed = audit.split('\n').filter((line) => line.includes('"action":"connector.request.completed"'));
say('radar requests:', requests.slice(-3).join('\n'));
say('radar completed:', completed.slice(-3).join('\n'));
check('radar issued a request at all (was zero before the fix)', requests.length > 0, String(requests.length));
check('requests carry the platform origin', requests.every((line) => line.includes(`origin=${base}`)), base);
check('at least one 200 with data', completed.some((line) => /status=200/.test(line)), String(completed.length));
check('plaintext exception logged exactly as required', /plaintext_origin_allowed origin=http:\/\//.test(logs) && /reason=platform_issued/.test(logs));

const body = await page.locator('body').innerText();
check('no network-failure banner', !body.includes('网络连接中断'));
check('no "尚未配置" copy', !body.includes('招标雷达尚未配置'));
const rows = await page.locator('.tender-table tbody tr').count().catch(() => 0);
say('radar table rows:', rows);
check('radar list rendered rows', rows > 0, String(rows));

const drawer = await openAccountDrawer(page);
const drawerText = await drawer.innerText();
check('drawer still shows the platform identity', drawerText.includes('qa-sales') || drawerText.includes(base));
await app.close();
reportChecks('18-owner-legacy-file');
