// Acceptance 4 + 15: radar traffic goes to the platform origin and comes back with data.
// The Authorization header itself is locked by the unit test (external-service.test.ts);
// here we assert the observable half: the audit request origin is the platform host even
// when tender-radar.json was hand-edited to a stale local address, and 127.0.0.1:8000
// never appears anywhere.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { check, freshDataDir, launchApp, loginIfNeeded, reportChecks, say, shot, status } from './lib.mjs';

const STALE = 'http://127.0.0.1:8000';
const dataDir = process.env.DATA_DIR || freshDataDir('radar-origin');
say(`dataDir=${dataDir}`);

let { app, page } = await launchApp(dataDir);
const settled = await loginIfNeeded(page);
const current = settled || (await status(page));
check('logged in (live)', current.state === 'live', current.state);
check('platform advertises tenderRadar', current.features?.tenderRadar === true, String(current.features?.tenderRadar));
const platformOrigin = current.baseUrl ? new URL(current.baseUrl).origin : '';
await app.close();

// P1: make the stored file point at a stale host, then restart logged in.
const radarFile = join(dataDir, 'external-services', 'tender-radar.json');
mkdirSync(dirname(radarFile), { recursive: true });
writeFileSync(radarFile, JSON.stringify({ mode: 'live', baseUrl: STALE, superseded: false }), 'utf8');
say('edited', radarFile, '->', STALE);

({ app, page } = await launchApp(dataDir));
await page.waitForTimeout(2500);
// Open the radar surface so it issues its first requests.
await page.getByTestId('agent-card-tender-radar').click({ timeout: 20000 }).catch(async () => {
  const cards = await page.locator('[data-testid^=agent-card]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-testid')));
  say('radar card missing; cards:', cards.join(','));
});
await page.waitForTimeout(8000);
await shot(page, '12-radar-origin');

const diagnostics = await page.evaluate(() => window.sparkii.diagnostics());
const audit = String(diagnostics.audit || '');
const requests = audit.split('\n').filter((line) => line.includes('"action":"connector.request"'));
const completed = audit.split('\n').filter((line) => line.includes('"action":"connector.request.completed"'));
say('radar audit lines:', requests.slice(-6).join('\n'));
say('radar completed lines:', completed.slice(-4).join('\n'));
check('radar issued at least one request', requests.length > 0, String(requests.length));
check('every audited radar request carries the platform origin',
  Boolean(platformOrigin) && requests.every((line) => line.includes(`origin=${platformOrigin}`)),
  platformOrigin);
check('at least one radar request completed with 200 (real data, not just an attempt)',
  completed.some((line) => /status=200/.test(line)), String(completed.length));
check('stale local origin never appears in diagnostics', !JSON.stringify(diagnostics).includes('127.0.0.1:8000'));
await app.close();
reportChecks('12-radar-origin');
