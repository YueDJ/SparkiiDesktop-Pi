// Item 1, second half: with the gate dismissed, a local agent must actually work
// (no platform session involved). A deterministic local model stub answers, so
// the check is "does a turn complete", not "is the button visible".
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { freshDataDir, launchApp, say, shot, status, brief, statOf, readJson, here, artifactDir, check, reportChecks } from './lib.mjs';

const dataDir = freshDataDir('localonly');
say(`dataDir=${dataDir}`);
const stub = spawn(process.execPath, [join(here, 'stub-model.mjs')], {
  env: { ...process.env, STUB_LOG: join(artifactDir, 'stub-model.log') },
  stdio: 'ignore',
});
await new Promise((r) => setTimeout(r, 800));

const { app, page } = await launchApp(dataDir);
await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60000 });
await page.getByRole('button', { name: '先不登录，只用本地 Agent' }).click();
await page.waitForTimeout(2000);
say('1) after 先不登录:', brief(await status(page)), '| settings.platform =', JSON.stringify(readJson(join(dataDir, 'settings.json')).platform));

const saved = await page.evaluate(async () => window.sparkii.saveSettings({
  activeProviderId: 'deepseek',
  defaultModel: 'deepseek-v4-flash',
  providers: [{ id: 'deepseek', name: 'DeepSeek (stub)', baseUrl: 'http://127.0.0.1:8899/v1', api: 'openai-completions' }],
  apiKey: 'stub-key',
}));
{
  const modelsFile = join(dataDir, 'pi-agent', 'models.json');
  const config = JSON.parse(readFileSync(modelsFile, 'utf8'));
  config.providers.deepseek = { ...config.providers.deepseek, models: [{ id: 'deepseek-v4-flash', name: 'stub', contextWindow: 128000, maxTokens: 4096 }] };
  writeFileSync(modelsFile, JSON.stringify(config, null, 2));
}
say('2) local model configured:', JSON.stringify(saved));

const run = await page.evaluate(async () => {
  const api = window.sparkii;
  const session = await api.openAgentWithContext('general', {});
  if (!session?.ok) return { ok: false, session };
  await api.setChatModel(session.sessionId, 'deepseek-v4-flash').catch(() => null);
  const sent = await api.promptSession(session.sessionId, '用一句话说明你是谁。');
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const state = await api.getChatState(session.sessionId).catch(() => null);
    if (state && state.state && state.state.isStreaming === false) break;
  }
  const opened = await api.openChatSession(session.sessionId).catch(() => null);
  const text = opened ? JSON.stringify(opened).slice(0, 600) : '';
  return { ok: true, sessionId: session.sessionId, sent, text };
});
say('3) local turn:', JSON.stringify(run.sent), '| sessionId', run.sessionId);
await page.waitForTimeout(2500);
await shot(page, '20-local-agent-turn');
const body = await page.locator('body').innerText().catch(() => '');
say('   assistant text on screen:', /已按检索到的条款汇总|制度要求/.test(body) || /Sparkii/.test(body));
say('   body excerpt:\n' + body.split('\n').slice(0, 14).join('\n'));
const sessionFile = statOf(join(dataDir, 'keyring', 'platform-session.enc'));
say('   platform session file present:', JSON.stringify(sessionFile));
check('skipped login is recorded, not an empty object', Boolean(readJson(join(dataDir, 'settings.json')).platform?.skippedLoginAt));
check('local agent answered with no platform session', /已按检索到的条款汇总|Sparkii/.test(body) && sessionFile === null, String(sessionFile));
await app.close();
stub.kill();
reportChecks('09-local-agent');
