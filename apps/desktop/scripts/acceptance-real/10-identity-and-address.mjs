// Acceptance 1: after login the account drawer shows the platform identity and the
// platform origin, and the whole page has no local RAG address / API-key badge.
import { check, freshDataDir, launchApp, loginIfNeeded, openAccountDrawer, reportChecks, say, shot, status } from './lib.mjs';

const dataDir = process.env.DATA_DIR || freshDataDir('identity');
say(`dataDir=${dataDir}`);
const { app, page } = await launchApp(dataDir);
const settled = await loginIfNeeded(page);
const current = settled || (await status(page));
say('platform status:', JSON.stringify({ state: current.state, baseUrl: current.baseUrl, managed: current.managed, email: current.email }));
check('logged in (live)', current.state === 'live', current.state);

const drawer = await openAccountDrawer(page);
const text = await drawer.innerText();
const pageText = await page.locator('body').innerText();
say('drawer:', text.replace(/\n+/g, ' | ').slice(0, 600));

check('drawer shows the platform display name or email',
  Boolean(current.displayName && text.includes(current.displayName)) || Boolean(current.email && text.includes(current.email)));
check('drawer shows the platform origin', Boolean(current.baseUrl) && text.includes(new URL(current.baseUrl).origin));
check('drawer shows no 127.0.0.1:9380', !pageText.includes('127.0.0.1:9380'));
check('drawer shows no API-key badge', !text.includes('API Key 已配置') && !text.includes('API Key 未配置'));
check('managed state has no local-identity wording', !text.includes('Desktop 本机账号'));
await shot(page, '10-identity-and-address');
await app.close();
reportChecks('10-identity-and-address');
