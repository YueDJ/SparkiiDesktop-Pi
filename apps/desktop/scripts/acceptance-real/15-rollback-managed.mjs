// Acceptance 11 + 16: managedSince survives a lost ticket, the settings page still refuses a
// manual address/key, and the old local key cannot be used (legacyKeyBlocked includes
// managedByPlatform).
//
// NOTE: this is an **equivalent state**, not the original trigger path. Plan v7 acceptance 16
// described making bootstrap fail to reach rollbackLogin; step 1b removed the only caller of
// rollbackLogin (migration is no longer a login precondition), so that trigger is unreachable.
// Deleting the stored ticket while keeping the managed marker reproduces exactly the state
// rollbackLogin used to leave behind (managedSince=1 + no ticket + supersededAt=0). It must not
// be read as "bootstrap failure rolls the login back" — it does not.
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { check, freshDataDir, launchApp, loginIfNeeded, openKnowledgeSettings, reportChecks, say, shot, status } from './lib.mjs';

const dataDir = process.env.DATA_DIR || freshDataDir('rollback-managed');
say(`dataDir=${dataDir}`);

let { app, page } = await launchApp(dataDir);
// Seed a legacy local connection before the platform takes over.
await page.evaluate(() => window.sparkii.saveRagSettings({
  baseUrl: 'http://127.0.0.1:9380',
  apiKey: 'legacy-key-for-rollback',
}));
const settled = await loginIfNeeded(page);
check('logged in (live)', settled?.state === 'live', settled?.state);
await app.close();

const ticket = join(dataDir, 'keyring', 'platform-session.enc');
check('platform ticket was persisted', existsSync(ticket), ticket);
rmSync(ticket, { force: true });
say('removed ticket:', ticket);

({ app, page } = await launchApp(dataDir));
await page.waitForTimeout(2500);
const current = await status(page);
say('status after restart:', JSON.stringify({ state: current.state, managed: current.managed, managedSince: current.managedSince }));
check('state is not live', current.state !== 'live', current.state);
check('managed marker survived', current.managed === true, String(current.managed));

// 无票启动会出登录门（D9）。托管标记仍为真：点「先不登录」进入应用，
// 设置页仍不得冒出旧地址/Key 输入框。
const skip = page.getByRole('button', { name: '先不登录，只用本地 Agent' });
if (await skip.isVisible().catch(() => false)) {
  await skip.click();
  await page.waitForTimeout(1200);
}
await openKnowledgeSettings(page);
const counts = await page.evaluate(() => ({
  ragBase: document.querySelectorAll('[data-testid=rag-base-url-input]').length,
  ragKey: document.querySelectorAll('[data-testid=rag-api-key-input]').length,
  ontoBase: document.querySelectorAll('[data-testid=sparkiionto-base-url-input]').length,
}));
check('no manual address/key input after rollback', counts.ragBase + counts.ragKey + counts.ontoBase === 0, JSON.stringify(counts));
// 平台身份与失效文案已移到「账号与平台」。
await page.getByRole('button', { name: '账号与平台' }).click();
await page.waitForTimeout(800);
const body = await page.locator('body').innerText();
check('copy says the login expired', body.includes('登录已失效'));
check('no 127.0.0.1:9380 on the page', !body.includes('127.0.0.1:9380'));
await shot(page, '15-rollback-managed');

// The old key must be unreachable: the probe fails on the missing platform session, it does
// not fall back to the seeded local connection.
const probe = await page.evaluate(() => window.sparkii.listRagDatasets());
say('listRagDatasets:', JSON.stringify(probe));
check('probe fails instead of using the old key', probe.ok === false);
check('probe names the platform session', String(probe.error || '').includes('平台'), String(probe.error || ''));
await app.close();
reportChecks('15-rollback-managed');
