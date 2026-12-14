// Item 6 (revoke: session survives, no reload, zero automatic retries) and
// item 7 (same device signs in again, audit row client_relogin_after_revoke).
import { join } from 'node:path';
import { freshDataDir, launchApp, say, shot, status, waitStatus, brief, statOf, sql, sh, accessLog, loginThroughGate, openPlatformPane, check, reportChecks } from './lib.mjs';

const BASE = process.env.PLATFORM_URL || 'https://127.0.0.1';
const EMAIL = process.env.PLATFORM_EMAIL || 'radar-verify@local.test';
const PASSWORD = process.env.PLATFORM_PASSWORD || 'CredInt!2026';
const dataDir = process.env.DATA_DIR || freshDataDir('revoke');
say(`dataDir=${dataDir}`);

const { app, page } = await launchApp(dataDir);
await loginThroughGate(page, { base: BASE, email: EMAIL, password: PASSWORD });
await waitStatus(page, (s) => s.state === 'live', 30000);
say('0) signed in:', brief(await status(page)));
say('   active sessions for this user:', sql(`select id, device_id, left(device_name,24), revoked_at, revoke_reason from client_session where user_id=(select id from user where email='${EMAIL}') order by created_at desc limit 5;`).out.trim());

// A marker that only survives if the renderer is not reloaded.
await page.evaluate(() => { window.__acceptMarker = 'alive'; });
const beforeKeyring = statOf(join(dataDir, 'keyring', 'platform-session.enc'));
say('   keyring platform-session.enc before revoke:', beforeKeyring);

// The user opens the account/platform pane (a normal in-app action) and then the
// administrator revokes the device out from under it.
await openPlatformPane(page);
await shot(page, '08-before-revoke');

const revoke = sql(`update client_session set revoked_at=now(3), revoke_reason='revoked_by_admin' where user_id=(select id from user where email='${EMAIL}') and revoked_at is null; select row_count();`);
say('1) admin revoke (SQL, same row the admin console writes):', revoke.out.trim());
const revokeAt = Date.now();

// The next cloud action is the user's own click: 刷新.
const refreshButton = page.getByRole('button', { name: '刷新', exact: true }).or(page.getByRole('button', { name: '重试', exact: true })).first();
await refreshButton.click({ timeout: 20000 });
await page.waitForTimeout(3000);
const after = await status(page);
say('2) after the next platform call:', brief(after));
const marker = await page.evaluate(() => window.__acceptMarker).catch(() => '<page gone>');
say('   renderer marker after revoke (proves no reload):', marker);
const paneText = await page.locator('[data-testid=platform-kb-section]').innerText().catch(() => '<gone>');
say('   account/platform pane text:\n' + paneText);
check('revoked pane says the device was signed out', paneText.includes('该设备已被注销'), paneText.replace(/\n+/g, ' | '));
check('revoked pane does not claim the login expired', !paneText.includes('登录已失效'));
check('revoked state survives the next platform call', after.state === 'revoked', after.state);
check('no renderer reload on revocation', marker === 'alive', String(marker));
await shot(page, '09-after-revoke');

// ── zero automatic retries: watch the gateway access log ────────────────
const platformLines = (text) => text.split('\n').filter((line) => /client\/bootstrap|client\/login|\/v1\//.test(line));
const logAfterClick = platformLines(accessLog().out);
say('3) gateway log: platform requests so far', logAfterClick.length, '| last:', logAfterClick.at(-1) ?? '-');
for (const waitMs of [30000, 60000]) {
  await page.waitForTimeout(waitMs);
  const elapsed = Math.round((Date.now() - revokeAt) / 1000);
  const now = platformLines(accessLog().out);
  say(`   t+${elapsed}s: platform requests now ${now.length} (delta ${now.length - logAfterClick.length})`);
  if (now.length !== logAfterClick.length) say('     ' + now.slice(logAfterClick.length).join('\n     '));
}
const st = await status(page);
say('   state after the idle window:', brief(st));
check('no automatic retries after revocation', platformLines(accessLog().out).length === logAfterClick.length, `delta ${platformLines(accessLog().out).length - logAfterClick.length}`);

// ── item 7: the same device signs in again ─────────────────────────────────
await page.getByRole('button', { name: '登录', exact: true }).first().click({ timeout: 15000 }).catch(() => say('   no 登录 button in the pane'));
await page.waitForTimeout(1200);
await shot(page, '10-gate-after-revoke');
await loginThroughGate(page, { base: BASE, email: EMAIL, password: PASSWORD });
const back = await waitStatus(page, (s) => s.state === 'live' || s.state === 'degraded', 30000);
say('4) re-login on the same device:', brief(back));
say('   device rows for this user:', sql(`select device_id, revoked_at is null as active, revoke_reason from client_session where user_id=(select id from user where email='${EMAIL}') order by created_at desc limit 4;`).out.trim());
const auditRows = sql(`select action, actor_id, target_id, create_date from security_audit_log where action in ('client_relogin_after_revoke','client_login_success','client_session_revoked','client_session_revoked_by_admin') order by create_date desc limit 6;`).out.trim();
say('   audit rows:', auditRows);
check('same device signs in again', back.state === 'live', back.state);
check('audit row client_relogin_after_revoke exists', auditRows.includes('client_relogin_after_revoke'));
await shot(page, '11-after-relogin');
reportChecks('02-revoke-relogin');
await app.close();
