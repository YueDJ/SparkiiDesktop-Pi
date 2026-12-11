// Item 10 retake: the client must report its own version (0.1.7), which is what
// the platform compares with min_client_version.
import { freshDataDir, launchApp, say, shot, status, brief, sql } from './lib.mjs';

const BASE = process.env.PLATFORM_URL || 'https://127.0.0.1';
const EMAIL = process.env.PLATFORM_EMAIL || 'radar-verify@local.test';
const PASSWORD = process.env.PLATFORM_PASSWORD || 'CredInt!2026';

say('=== item 10: min_client_version ===');
say('1) set min_client_version=9.9.9:', sql(`update system_settings set value='{"min_client_version":"9.9.9"}', update_time=unix_timestamp(now(3))*1000 where name='client_policy';`).out.trim() || 'row updated');
say('   stored policy:', sql(`select value from system_settings where name='client_policy';`).out.trim());
await new Promise((r) => setTimeout(r, 8000));

const dataDir = freshDataDir('version');
const { app, page } = await launchApp(dataDir);
say('   app.getVersion() seen by main:', await app.evaluate(({ app: a }) => a.getVersion()));
await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60000 });
await page.fill('input[name=platform-address]', BASE);
await page.fill('input[name=username]', EMAIL);
await page.fill('input[name=password]', PASSWORD);
await shot(page, '15a-version-gate-before-submit');
await page.getByRole('button', { name: '登录', exact: true }).click();
await page.waitForTimeout(6000);
const testid = await page.evaluate(() => {
  const node = document.querySelector('[data-testid^=platform-gate]');
  return node ? node.getAttribute('data-testid') : null;
});
say('   gate testid:', testid, '| status:', brief(await status(page)));
say('   page text:\n' + (await page.locator('[data-testid=platform-gate-blocked]').innerText().catch(() => '<not blocked>')));
say('   inputs on that page:', await page.locator('input').count());
say('   entries named 前往软件更新:', await page.getByRole('button', { name: '前往软件更新' }).count());
await shot(page, '15b-version-gate');
say('   audit rows for the rejection:', sql(`select action, target_id from security_audit_log where action='client_version_rejected' order by create_date desc limit 2;`).out.trim());
say('2) reset the policy:', sql(`update system_settings set value='{}' where name='client_policy';`).out.trim() || 'row updated');
await app.close();
