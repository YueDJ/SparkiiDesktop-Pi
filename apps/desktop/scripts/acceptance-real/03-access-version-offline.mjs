// Items 8 (client access switch), 10 (min_client_version gate) and 5 (platform
// unreachable: retry keeps the ticket, no cached data rows).
import { join } from 'node:path';
import { freshDataDir, launchApp, say, shot, status, waitStatus, brief, statOf, sql, sh, loginThroughGate, openKnowledgePane, openSettings, check, reportChecks, waitForStack, caPath } from './lib.mjs';

const BASE = process.env.PLATFORM_URL || 'https://127.0.0.1';
const EMAIL = process.env.PLATFORM_EMAIL || 'radar-verify@local.test';
const PASSWORD = process.env.PLATFORM_PASSWORD || 'CredInt!2026';

const setAccess = (on) => sql(`insert into system_settings (name,create_time,create_date,update_time,update_date,source,data_type,value) values ('client_access_enabled',unix_timestamp(now(3))*1000,now(3),unix_timestamp(now(3))*1000,now(3),'variable','bool','${on}') on duplicate key update value=values(value), update_time=values(update_time);`);
const setPolicy = (json) => sql(`insert into system_settings (name,create_time,create_date,update_time,update_date,source,data_type,value) values ('client_policy',unix_timestamp(now(3))*1000,now(3),unix_timestamp(now(3))*1000,now(3),'variable','json','${json}') on duplicate key update value=values(value), update_time=values(update_time);`);

// ── Item 8: the deployment closes client access ────────────────────────────
{
  say('=== item 8: client access switch ===');
  const dataDir = freshDataDir('access');
  const { app, page } = await launchApp(dataDir);
  await loginThroughGate(page, { base: BASE, email: EMAIL, password: PASSWORD });
  await waitStatus(page, (s) => s.state === 'live', 30000);
  say('0) live:', brief(await status(page)));
  await page.evaluate(() => { window.__acceptMarker = 'alive'; });

  say('1) close the switch:', setAccess('false').out.trim() || 'ok');
  const pane = await openKnowledgePane(page);
  say('   pane after opening settings:', pane.replace(/\n+/g, ' | '));
  await page.getByRole('button', { name: '刷新', exact: true }).or(page.getByRole('button', { name: '重试', exact: true })).first().click({ timeout: 20000 });
  await page.waitForTimeout(2500);
  say('   status:', brief(await status(page)));
  const paneText = await page.locator('[data-testid=platform-kb-section]').innerText().catch(() => '<gone>');
  say('   pane text:\n' + paneText);
  const reloginEntry = await page.getByRole('button', { name: '重新登录' }).count();
  say('   "重新登录" entries on screen:', reloginEntry);
  check('access pane states the deployment gate', paneText.includes('该部署未开放客户端接入'));
  check('access pane does not claim a network failure', !paneText.includes('无法连接平台'), paneText.replace(/\n+/g, ' | '));
  check('access pane offers no 重新登录', reloginEntry === 0, String(reloginEntry));
  say('   renderer marker still alive:', await page.evaluate(() => window.__acceptMarker).catch(() => '<page gone>'));
  await shot(page, '12-access-disabled-pane');

  say('2) reopen the switch:', setAccess('true').out.trim() || 'ok');
  await page.getByRole('button', { name: '重试', exact: true }).first().click({ timeout: 20000 });
  await page.waitForTimeout(3000);
  say('   after 重试:', brief(await status(page)));
  await shot(page, '13-access-restored');

  // 3) the full-page variant: closed deployment + no ticket + a login attempt
  await page.getByRole('button', { name: '退出登录', exact: true }).first().click({ timeout: 20000 }).catch(() => say('   no 退出登录 button'));
  await page.waitForTimeout(2500);
  say('3) after logout (gate, expecting 登录 form):', brief(await status(page)));
  await setAccess('false');
  await page.waitForTimeout(3000);
  await page.getByRole('button', { name: '登录', exact: true }).first().click({ timeout: 20000 }).catch(() => say('   no 登录 button'));
  await page.waitForTimeout(1500);
  const gateNow = await page.evaluate(() => {
    const node = document.querySelector('[data-testid^=platform-gate]');
    return node ? node.getAttribute('data-testid') : null;
  });
  say('   gate testid:', gateNow);
  const accessGateText = await page.locator('[data-testid=platform-gate-access-disabled]').innerText().catch(() => '<not the access page>');
  say('   access-disabled page text:\n' + accessGateText);
  say('   inputs on that page:', await page.locator('input').count());
  say('   "重新登录" entries on that page:', await page.getByRole('button', { name: '重新登录' }).count());
  await shot(page, '14-access-disabled-fullpage');
  await setAccess('true');
  await app.close();
}

// ── Item 10: min_client_version above the running client ──────────────────
{
  say('=== item 10: version gate ===');
  const dataDir = freshDataDir('version');
  say('1) policy min_client_version=9.9.9:', setPolicy('{"min_client_version":"9.9.9"}').out.trim() || 'ok');
  const { app, page } = await launchApp(dataDir);
  await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60000 });
  await page.fill('input[name=platform-address]', BASE);
  await page.fill('input[name=username]', EMAIL);
  await page.fill('input[name=password]', PASSWORD);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForTimeout(6000);
  const gateNow = await page.evaluate(() => {
    const node = document.querySelector('[data-testid^=platform-gate]');
    return node ? node.getAttribute('data-testid') : null;
  });
  say('   gate testid:', gateNow, '| status:', brief(await status(page)));
  const text = await page.locator('[data-testid=platform-gate-blocked]').innerText().catch(() => '<not blocked>');
  say('   blocked page text:\n' + text);
  say('   inputs on that page:', await page.locator('input').count());
  await shot(page, '15-version-gate');
  await setPolicy('{}');
  await app.close();
}

// ── Item 5: platform unreachable ──────────────────────────────────────────
{
  say('=== item 5: platform unreachable ===');
  const dataDir = freshDataDir('offline');
  const { app, page } = await launchApp(dataDir);
  await loginThroughGate(page, { base: BASE, email: EMAIL, password: PASSWORD });
  await waitStatus(page, (s) => s.state === 'live', 30000);
  const paneBefore = await openKnowledgePane(page);
  say('0) live, pane rows:', paneBefore.split('\n').filter((l) => /份文档/.test(l)).length);
  const ticketBefore = statOf(join(dataDir, 'keyring', 'platform-session.enc'));
  say('   keyring platform-session.enc:', ticketBefore);

  say('1) take the gateway down (the local stack is loopback-only, so a NIC-level cut is simulated at the TCP path)');
  sh('docker stop docker-ragflow-cpu-1', 240000);
  const down = await waitForStack({ up: false, url: BASE });
  check('gateway is really down before the offline attempt', down);
  await page.getByRole('button', { name: '刷新', exact: true }).or(page.getByRole('button', { name: '重试', exact: true })).first().click({ timeout: 25000 });
  await page.waitForTimeout(6000);
  const offline = await status(page);
  say('   status offline:', brief(offline));
  const paneOffline = await page.locator('[data-testid=platform-kb-section]').innerText().catch(() => '<gone>');
  say('   pane text offline:\n' + paneOffline);
  const offlineRows = paneOffline.split('\n').filter((l) => /份文档/.test(l)).length;
  say('   dataset rows while offline:', offlineRows);
  const gateVisible = await page.locator('[data-testid^=platform-gate]').count();
  say('   gate dialogs on screen (must be 0: a network failure is not a logout):', gateVisible);
  const ticketDuring = statOf(join(dataDir, 'keyring', 'platform-session.enc'));
  say('   keyring file while offline:', ticketDuring, '| unchanged =', JSON.stringify(ticketBefore) === JSON.stringify(ticketDuring));
  check('offline state is degraded (not signed out)', offline.state === 'degraded', offline.state);
  check('offline pane says the platform is unreachable', paneOffline.includes('无法连接平台'));
  check('offline pane shows no stale dataset rows', offlineRows === 0, String(offlineRows));
  check('ticket kept in the keyring while offline', JSON.stringify(ticketBefore) === JSON.stringify(ticketDuring));
  check('a network failure is not a logout', gateVisible === 0, String(gateVisible));
  await shot(page, '16-offline-pane');

  say('2) bring the gateway back');
  sh('docker start docker-ragflow-cpu-1', 240000);
  const restored = await waitForStack({ up: true, url: BASE, caFile: caPath });
  check('gateway answers again (host path, same as the app) before the user retries', restored);
  await page.getByRole('button', { name: '重试', exact: true }).first().click({ timeout: 25000 });
  let recovered = await status(page);
  for (let i = 0; i < 20 && recovered.state !== 'live'; i += 1) {
    await page.waitForTimeout(1000);
    recovered = await status(page);
  }
  say('   after 重试:', brief(recovered));
  await page.waitForTimeout(1500);
  const paneBack = await page.locator('[data-testid=platform-kb-section]').innerText().catch(() => '<gone>');
  const rowsBack = paneBack.split('\n').filter((l) => /份文档/.test(l)).length;
  say('   dataset rows after recovery:', rowsBack);
  check('one retry after recovery returns to live', recovered.state === 'live', recovered.state);
  check('retry after recovery shows the dataset rows again', rowsBack === 3, String(rowsBack));
  await shot(page, '17-offline-recovered');
  await app.close();
  reportChecks('03-access-version-offline');
}
