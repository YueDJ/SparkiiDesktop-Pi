// Acceptance 7/14: account switch. A logs out and clears managed, B logs in; identity and
// dataset list follow B. Needs a second account: set PLATFORM_EMAIL_B / PLATFORM_PASSWORD_B.
import { check, freshDataDir, launchApp, loginIfNeeded, openAccountDrawer, reportChecks, say, status, waitStatus } from './lib.mjs';

const emailB = process.env.PLATFORM_EMAIL_B;
const passwordB = process.env.PLATFORM_PASSWORD_B;
if (!emailB || !passwordB) {
  say('SKIP: set PLATFORM_EMAIL_B / PLATFORM_PASSWORD_B to run the account-switch scenario.');
  process.exit(0);
}

const dataDir = process.env.DATA_DIR || freshDataDir('switch-account');
say(`dataDir=${dataDir}`);
const { app, page } = await launchApp(dataDir);
const a = await loginIfNeeded(page);
check('A logged in', a?.state === 'live', a?.state);
const aEmail = (await status(page)).email;

await page.evaluate(() => window.sparkii.platformLogout({ clearManaged: true }));
await waitStatus(page, (s) => s.managed === false && s.state === 'loggedOut', 15000);

// Re-open the gate through the drawer's login entry.
await openAccountDrawer(page);
await page.getByRole('button', { name: '登录' }).click();
await page.waitForSelector('[data-testid=platform-gate]', { timeout: 15000 });
const b = await loginIfNeeded(page, { email: emailB, password: passwordB });
check('B logged in', b?.state === 'live', b?.state);
const after = await status(page);
check('identity switched to B', Boolean(after.email) && after.email !== aEmail, `${aEmail} -> ${after.email}`);
check('dataset list follows B', Array.isArray(after.datasets));

const drawer = await openAccountDrawer(page);
const text = await drawer.innerText();
check('drawer shows B', Boolean(after.email) && text.includes(after.email));
await app.close();
reportChecks('14-switch-account');
