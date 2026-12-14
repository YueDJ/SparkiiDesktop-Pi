// Acceptance 5/6/8/11: while platform-managed, the knowledge settings page never shows a
// manual address/key input, no mock/live switch and no 127.0.0.1:9380 — including after the
// ticket is gone (logout keeps the managed marker until the user explicitly clears it).
import { check, freshDataDir, launchApp, loginIfNeeded, openKnowledgeSettings, reportChecks, say, shot, status, waitStatus } from './lib.mjs';

const dataDir = process.env.DATA_DIR || freshDataDir('managed-invisible');
say(`dataDir=${dataDir}`);
const { app, page } = await launchApp(dataDir);
const settled = await loginIfNeeded(page);
const current = settled || (await status(page));
check('logged in (live)', current.state === 'live', current.state);

const inspect = async (label) => {
  await openKnowledgeSettings(page);
  const body = await page.locator('body').innerText();
  const counts = await page.evaluate(() => ({
    ragBase: document.querySelectorAll('[data-testid=rag-base-url-input]').length,
    ragKey: document.querySelectorAll('[data-testid=rag-api-key-input]').length,
    ontoBase: document.querySelectorAll('[data-testid=sparkiionto-base-url-input]').length,
    ontoToken: document.querySelectorAll('[data-testid=sparkiionto-api-token-input]').length,
  }));
  say(`${label} inputs:`, JSON.stringify(counts));
  check(`${label}: no manual address/key inputs`,
    counts.ragBase + counts.ragKey + counts.ontoBase + counts.ontoToken === 0, JSON.stringify(counts));
  check(`${label}: no 127.0.0.1:9380`, !body.includes('127.0.0.1:9380'));
  check(`${label}: no mock/live switch copy`, !/\bmock\b/i.test(body) && !/\blive\b/i.test(body));
  await shot(page, `13-managed-${label}`);
};
await inspect('live');

// Plain logout keeps managed (only an explicit clearManaged returns to unmanaged).
await page.evaluate(() => window.sparkii.platformLogout());
const after = await waitStatus(page, (s) => s.state === 'loggedOut', 15000);
check('logout keeps the managed marker', after.managed === true, String(after.managed));
await inspect('logged-out');
// 平台身份与失效文案已移到「账号与平台」，知识库只留数据集与检索。
await page.getByRole('button', { name: '账号与平台' }).click();
await page.waitForTimeout(800);
const body = await page.locator('body').innerText();
check('copy says the login expired instead of "未登录"', body.includes('登录已失效'));

await page.evaluate(() => window.sparkii.platformLogout({ clearManaged: true }));
const cleared = await waitStatus(page, (s) => s.managed === false, 15000);
check('explicit clear drops the managed marker', cleared.managed === false, String(cleared.managed));
await app.close();
reportChecks('13-managed-invisible');
