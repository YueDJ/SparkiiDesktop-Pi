// Retakes with the right sequencing:
//  · item 8 full-page variant: the deployment is closed *and* the user tries to sign in.
//  · item 10: min_client_version above the running client, with the platform's
//    5-second policy cache given time to expire before the attempt.
import { freshDataDir, launchApp, say, shot, status, waitStatus, brief, sql, loginThroughGate, check, reportChecks } from './lib.mjs';

const BASE = process.env.PLATFORM_URL || 'https://127.0.0.1';
const EMAIL = process.env.PLATFORM_EMAIL || 'radar-verify@local.test';
const PASSWORD = process.env.PLATFORM_PASSWORD || 'CredInt!2026';

const setAccess = (on) => sql(`update system_settings set value='${on}', update_time=unix_timestamp(now(3))*1000 where name='client_access_enabled';`);
const setMinVersion = (v) => sql(`update system_settings set value='{"min_client_version":"${v}"}', update_time=unix_timestamp(now(3))*1000 where name='client_policy';`);

// ── item 8, full page: closed deployment + a login attempt ─────────────────
{
  say('=== item 8b: closed deployment, no ticket, login attempt ===');
  say('1) close the switch:', setAccess('false').out.trim() || 'row updated');
  await new Promise((r) => setTimeout(r, 8000)); // let the platform's 5s settings cache expire
  const dataDir = freshDataDir('access-page');
  const { app, page } = await launchApp(dataDir);
  await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60000 });
  await page.fill('input[name=platform-address]', BASE);
  await page.fill('input[name=username]', EMAIL);
  await page.fill('input[name=password]', PASSWORD);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForTimeout(5000);
  const testid = await page.evaluate(() => {
    const node = document.querySelector('[data-testid^=platform-gate]');
    return node ? node.getAttribute('data-testid') : null;
  });
  say('   gate testid:', testid, '| status:', brief(await status(page)));
  say('   page text:\n' + (await page.locator('[data-testid=platform-gate-access-disabled]').innerText().catch(() => '<not the access page>')));
  say('   inputs on that page:', await page.locator('input').count());
  say('   entries named 重新登录:', await page.getByRole('button', { name: '重新登录' }).count());
  const loginEntries = await page.getByRole('button', { name: '登录', exact: true }).count();
  say('   entries named 登录:', loginEntries);
  check('closed deployment blocks the whole page', testid === 'platform-gate-access-disabled', String(testid));
  check('closed-deployment page has no inputs', (await page.locator('input').count()) === 0);
  check('closed-deployment page offers no 登录/重新登录', loginEntries === 0);
  await shot(page, '14-access-disabled-fullpage');
  reportChecks('04-access-page');
  say('2) reopen the switch:', setAccess('true').out.trim() || 'row updated');
  await page.getByRole('button', { name: '先不登录，只用本地 Agent' }).click();
  await page.waitForTimeout(1500);
  say('   after 先不登录, page is the shell:', await page.locator('[data-testid^=agent-card]').count() > 0);
  await app.close();
}

// ── item 10: version gate ─────────────────────────────────────────────────
{
  say('=== item 10: min_client_version ===');
  say('1) set min_client_version=9.9.9:', setMinVersion('9.9.9').out.trim() || 'row updated');
  await new Promise((r) => setTimeout(r, 8000));
  const dataDir = freshDataDir('version');
  const { app, page } = await launchApp(dataDir);
  await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60000 });
  await page.fill('input[name=platform-address]', BASE);
  await page.fill('input[name=username]', EMAIL);
  await page.fill('input[name=password]', PASSWORD);
  await shot(page, '15a-version-gate-before-submit');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForTimeout(5000);
  const testid = await page.evaluate(() => {
    const node = document.querySelector('[data-testid^=platform-gate]');
    return node ? node.getAttribute('data-testid') : null;
  });
  say('   gate testid:', testid, '| status:', brief(await status(page)));
  say('   page text:\n' + (await page.locator('[data-testid=platform-gate-blocked]').innerText().catch(() => '<not blocked>')));
  say('   inputs on that page:', await page.locator('input').count());
  const updateEntries = await page.getByRole('button', { name: '前往软件更新' }).count();
  say('   entries named 前往软件更新:', updateEntries);
  check('old client is blocked on the whole page', testid === 'platform-gate-blocked', String(testid));
  check('version block offers the upgrade action', updateEntries === 1, String(updateEntries));
  check('version block has no input fields', (await page.locator('input').count()) === 0);
  await shot(page, '15b-version-gate');
  say('2) reset the policy:', sql(`update system_settings set value='{}' where name='client_policy';`).out.trim() || 'row updated');
  await app.close();
}
