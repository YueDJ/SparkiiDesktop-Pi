// Real-machine evidence for the account drawer's 「退出登录」 entry:
// managed machine (managed marker set, no ticket) → open the drawer → one click →
// the drawer stays open and flips to the un-logged-in view in place, the platform
// identity card and its 服务地址 disappear, and the managed marker is really cleared
// (settings.json + platformStatus().managed). No second confirm dialog, no icon button.
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  check, freshDataDir, launchApp, openAccountDrawer, reportChecks, say, shot, status, waitStatus, writeArtifact,
} from './lib.mjs';

const dataDir = process.env.DATA_DIR || freshDataDir('account-logout');
say(`dataDir=${dataDir}`);

// Managed but ticket-less: exactly the state after a 30-day rollback / expired ticket.
// It is the only way to reach the drawer's managed card without a live platform stack.
writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
  platform: { baseUrl: 'https://platform.company.example', email: 'chen@company.example' },
  legacy: { managedSince: '2026-12-11T00:00:00.000Z' },
}, null, 2), 'utf8');

const { app, page } = await launchApp(dataDir, {}, [
  // A Sparkii window may already be open on this machine; the single-instance lock would
  // make this run exit(0) before any window exists. Its own user-data dir gives it its own lock.
  `--user-data-dir=${join(tmpdir(), `accept-ud-${process.pid}`)}`,
]);

// No ticket on a managed machine: the first-run gate appears, so take the local exit.
const gate = await page.$('[data-testid=platform-gate]');
if (gate) {
  say('gate shown (no ticket); taking 先不登录');
  await page.getByRole('button', { name: /先不登录/ }).first().click({ timeout: 20000 });
  await page.waitForTimeout(800);
}
const before = await status(page);
say('before logout:', JSON.stringify(before));
check('managed before logout', before.managed === true, String(before.managed));

const dialog = await openAccountDrawer(page);
await page.waitForTimeout(400);
const beforeBody = await dialog.innerText();
check('drawer shows the 平台身份 card', beforeBody.includes('平台身份'), beforeBody.slice(0, 80));
const logoutButton = dialog.getByTestId('platform-logout');
check('「退出登录」 is a visible text button', await logoutButton.isVisible(), await logoutButton.innerText().catch(() => ''));
check('the button carries text, not an icon', (await logoutButton.innerText()).trim() === '退出登录');
check('the copy under it warns what logging out costs',
  beforeBody.includes('退出后知识库与招标雷达需重新登录'));
check('no old 9380 / API Key fields while managed',
  !beforeBody.includes('9380') && !/API ?Key/i.test(beforeBody));
await shot(page, '19-logout-1-managed-drawer');
writeArtifact('19-logout-before.txt', [
  `status: ${JSON.stringify(before)}`,
  '--- drawer text ---',
  beforeBody,
].join('\n'));

// One click, no confirmation dialog.
await logoutButton.click({ timeout: 20000 });

const after = await waitStatus(page, (s) => s.managed === false, 20000);
say('after logout:', JSON.stringify(after));
check('the managed marker is really gone (platformStatus)', after.managed === false, String(after.managed));

// The drawer must still be open and already showing the un-logged-in view.
const stillOpen = page.getByRole('dialog', { name: '账号' });
check('the drawer stays open after logout', await stillOpen.isVisible().catch(() => false));
await page.waitForTimeout(600);
const afterBody = await stillOpen.innerText();
check('平台身份 card is gone', !afterBody.includes('平台身份'));
check('本机身份 is shown instead', afterBody.includes('本机身份'));
check('平台连接 says 未登录', afterBody.includes('未登录'));
check('a 登录 entry is offered in place', afterBody.includes('登录'));
check('no 服务地址 / platform origin left behind',
  !afterBody.includes('服务地址') && !afterBody.includes('platform.company.example'));
check('no old 9380 / API Key fields after logout',
  !afterBody.includes('9380') && !/API ?Key/i.test(afterBody));
check('no full-page login gate took over', (await page.$('.platform-gate')) === null);
await shot(page, '19-logout-2-unlogged-drawer');
writeArtifact('19-logout-after.txt', [
  `status: ${JSON.stringify(after)}`,
  '--- drawer text ---',
  afterBody,
].join('\n'));

// The persisted marker is what survives a restart: it must be dropped by the same click.
const settingsFile = join(dataDir, 'settings.json');
const saved = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, 'utf8')) : {};
say('settings.json after logout:', JSON.stringify(saved));
check('settings.json no longer carries legacy.managedSince', !saved?.legacy?.managedSince);

await app.close();
reportChecks('19-account-drawer-logout');
