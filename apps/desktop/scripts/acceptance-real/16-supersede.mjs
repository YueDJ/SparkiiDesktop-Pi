// Acceptance 9: the legacy supersede transaction runs once, is idempotent across restarts,
// and disables the old radar config file.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, freshDataDir, launchApp, loginIfNeeded, reportChecks, say } from './lib.mjs';

const dataDir = process.env.DATA_DIR || freshDataDir('supersede');
say(`dataDir=${dataDir}`);
const settingsFile = join(dataDir, 'settings.json');
const radarFile = join(dataDir, 'external-services', 'tender-radar.json');

let { app, page } = await launchApp(dataDir);
// Seed a legacy connection (settings.rag) and a legacy radar config file before login.
await page.evaluate(() => window.sparkii.saveRagSettings({
  baseUrl: 'http://127.0.0.1:9380',
  apiKey: 'legacy-key-for-supersede',
}));
mkdirSync(join(dataDir, 'external-services'), { recursive: true });
writeFileSync(radarFile, JSON.stringify({ mode: 'live', baseUrl: 'http://127.0.0.1:9380' }), 'utf8');
await app.close();

({ app, page } = await launchApp(dataDir));
const settled = await loginIfNeeded(page);
check('logged in (live)', settled?.state === 'live', settled?.state);
await page.waitForTimeout(1500);
const first = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')).legacy : null;
say('legacy after login:', JSON.stringify(first));
check('supersededAt written', Boolean(first?.supersededAt), JSON.stringify(first));
if (existsSync(radarFile)) {
  const config = JSON.parse(readFileSync(radarFile, 'utf8'));
  check('legacy radar config disabled', config.mode === 'disabled' && config.superseded === true, JSON.stringify(config));
}
await app.close();

const at = first?.supersededAt;
({ app, page } = await launchApp(dataDir));
await page.waitForTimeout(2500);
const second = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')).legacy : null;
check('restart does not rewrite supersededAt', second?.supersededAt === at, `${at} -> ${second?.supersededAt}`);
await app.close();
reportChecks('16-supersede');
