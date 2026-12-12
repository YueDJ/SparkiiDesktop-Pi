// Items 1 + 2 + 3: first-start gate, local-only path, then a real login against
// the local stack, bootstrap payload, and the "no plaintext credential" greps.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { freshDataDir, launchApp, say, shot, status, waitStatus, brief, statOf, readJson } from './lib.mjs';

const BASE = process.env.PLATFORM_URL || 'https://127.0.0.1';
const EMAIL = process.env.PLATFORM_EMAIL || 'radar-verify@local.test';
const PASSWORD = process.env.PLATFORM_PASSWORD || 'CredInt!2026';
const dataDir = process.env.DATA_DIR || freshDataDir('a');
say(`dataDir=${dataDir}`);

const settingsFile = join(dataDir, 'settings.json');
const keyringDir = join(dataDir, 'keyring');

// ── Item 1: first start shows the gate; "先不登录" works and is recorded ──────
let { app, page } = await launchApp(dataDir);
await page.waitForSelector('[data-testid=platform-gate], [data-testid=platform-gate-blocked], [data-testid=platform-gate-access-disabled], [data-testid=platform-gate-unsupported]', { timeout: 60000 });
const gateTestId = await page.evaluate(() => {
  const node = document.querySelector('[data-testid^=platform-gate]');
  return node ? node.getAttribute('data-testid') : null;
});
say('1) gate on first start:', gateTestId);
say('   status:', brief(await status(page)));
say('   settings.json exists before skip:', existsSync(settingsFile));
await shot(page, '01-first-start-gate');

const skip = page.getByRole('button', { name: '先不登录，只用本地 Agent' });
await skip.click();
await page.waitForTimeout(1500);
say('   after skip, settings.json =', existsSync(settingsFile) ? JSON.stringify(readJson(settingsFile).platform) : '<missing>');
await shot(page, '02-after-skip-local-only');

// Local agent usable: the shell is up and an agent surface opens with a composer.
const shellVisible = await page.locator('[data-testid^=agent-card], nav').first().isVisible().catch(() => false);
say('   shell visible after skip:', shellVisible);
const surface = await page.evaluate(async () => {
  const api = window.sparkii;
  const agents = await api.listProviders().catch(() => null);
  return { hasListProviders: Boolean(agents) };
});
say('   preload api reachable:', surface);

// Open the general agent and look at the composer (local ability without a platform).
await page.getByTestId('agent-card-general').click({ timeout: 20000 }).catch(async () => {
  say('   agent-card-general missing, listing cards');
  const names = await page.locator('[data-testid^=agent-card]').evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-testid')));
  say('   cards:', names.join(','));
});
await page.waitForTimeout(2500);
await shot(page, '03-local-agent-surface');
const composerVisible = await page.locator('textarea, [contenteditable=true]').first().isVisible().catch(() => false);
say('   composer visible (local agent usable):', composerVisible);
await app.close();

// ── Item 2: second start shows the gate again (no ticket), then logs in ───────
({ app, page } = await launchApp(dataDir));
await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60000 });
say('2) gate on second start (no ticket):', brief(await status(page)));
await shot(page, '04-second-start-gate');

await page.fill('input[name=platform-address]', BASE);
await page.fill('input[name=username]', EMAIL);
await page.fill('input[name=password]', PASSWORD);
await shot(page, '05-login-filled');
await page.getByRole('button', { name: '登录', exact: true }).click();
const live = await waitStatus(page, (s) => s.state === 'live' || s.state === 'degraded' || s.blocked, 30000);
say('   after login submit:', brief(live));
await page.waitForTimeout(1000);
await shot(page, '06-after-login');

const full = await status(page);
say('   full status:', JSON.stringify(full, null, 1));

// Settings → 知识库 pane: platform datasets must render rows.
await page.getByRole('button', { name: /设置/ }).first().click({ timeout: 15000 }).catch(async () => {
  say('   settings button not found by name, trying keyboard');
  await page.keyboard.press('Control+Comma');
});
await page.waitForTimeout(1200);
await page.getByText('知识库', { exact: true }).first().click({ timeout: 15000 }).catch(() => say('   knowledge nav not found'));
await page.waitForTimeout(1500);
await shot(page, '07-settings-knowledge-pane');
const paneText = await page.locator('[data-testid=platform-kb-section]').innerText().catch(() => '<no platform-kb-section>');
say('   platform-kb-section text:\n' + paneText);

// ── Item 3: nothing secret on disk ───────────────────────────────────────────
await app.close();
const files = [];
(function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else files.push(p);
  }
})(dataDir);
say('3) files under dataDir:', files.length);
const grep = (needle) => files.filter((f) => {
  try { return readFileSync(f).includes(needle); } catch { return false; }
});
const spk = grep('spk_');
say('   files containing "spk_":', spk.length, spk.slice(0, 5));
const pw = grep(PASSWORD);
say('   files containing the password:', pw.length, pw.slice(0, 5));
say('   settings.json:', existsSync(settingsFile) ? readFileSync(settingsFile, 'utf8').slice(0, 800) : '<missing>');
if (existsSync(keyringDir)) {
  say('   keyring entries:', readdirSync(keyringDir).map((n) => `${n} ${JSON.stringify(statOf(join(keyringDir, n)))}`).join(' | '));
}
