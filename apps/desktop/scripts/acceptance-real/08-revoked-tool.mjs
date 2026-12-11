// Item 6, tool level: a revoked device must make the knowledge *tool* answer
// PLATFORM_SESSION_EXPIRED without ending the session. Also proves the startup
// sweep repairs a session file that was written before the scrub fix.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { freshDataDir, launchApp, say, shot, status, waitStatus, brief, loginThroughGate, here, sql, readJson, artifactDir } from './lib.mjs';

const BASE = process.env.PLATFORM_URL || 'https://127.0.0.1';
const EMAIL = process.env.PLATFORM_EMAIL || 'radar-verify@local.test';
const PASSWORD = process.env.PLATFORM_PASSWORD || 'CredInt!2026';
const DATASET = process.env.DATASET_ID || 'bfb09d74ac2911f1a0d595ceebdf8481';

// ── (a) startup sweep repairs the file the pre-fix build left behind ───────
const polluted = process.argv[2];
if (polluted) {
  say('=== startup sweep on the pre-fix data dir ===');
  const fragment = '强烈的责任心是执行力的重要保证';
  const filesOf = (dir) => {
    const out = [];
    (function walk(d) {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, entry.name);
        if (entry.isDirectory()) walk(p); else out.push(p);
      }
    })(dir);
    return out;
  };
  const before = filesOf(polluted).filter((f) => readFileSync(f).includes(fragment));
  say('   files holding the fragment before launch:', before.length, before.map((f) => f.slice(polluted.length + 1)));
  const { app } = await launchApp(polluted);
  await new Promise((r) => setTimeout(r, 6000));
  await app.close();
  const after = filesOf(polluted).filter((f) => readFileSync(f).includes(fragment));
  say('   files holding the fragment after the startup sweep:', after.length, after.map((f) => f.slice(polluted.length + 1)));
}

// ── (b) revoke mid-session: the tool answers PLATFORM_SESSION_EXPIRED ──────
const stub = spawn(process.execPath, [join(here, 'stub-model.mjs')], {
  env: { ...process.env, STUB_LOG: join(artifactDir, 'stub-model.log') },
  stdio: 'ignore',
});
await new Promise((r) => setTimeout(r, 800));

say('=== item 6, tool level ===');
const dataDir = freshDataDir('revoke-tool');
say(`dataDir=${dataDir}`);
const { app, page } = await launchApp(dataDir);
await loginThroughGate(page, { base: BASE, email: EMAIL, password: PASSWORD });
await waitStatus(page, (s) => s.state === 'live', 30000);
await page.evaluate(async () => window.sparkii.saveSettings({
  activeProviderId: 'deepseek',
  defaultModel: 'deepseek-v4-flash',
  providers: [{ id: 'deepseek', name: 'DeepSeek (stub)', baseUrl: 'http://127.0.0.1:8899/v1', api: 'openai-completions' }],
  apiKey: 'stub-key',
}));
{
  const modelsFile = join(dataDir, 'pi-agent', 'models.json');
  const config = readJson(modelsFile);
  config.providers.deepseek = { ...config.providers.deepseek, models: [{ id: 'deepseek-v4-flash', name: 'stub', contextWindow: 128000, maxTokens: 4096 }] };
  writeFileSync(modelsFile, JSON.stringify(config, null, 2));
}
const created = await page.evaluate(async (datasetId) => {
  const api = window.sparkii;
  const session = await api.openAgentWithContext('knowledge-qa', {});
  await api.setSessionKnowledge(session.sessionId, { mode: 'ids', datasetIds: [datasetId] });
  return session;
}, DATASET);
say('1) session open:', JSON.stringify(created));

const turn = async (text) => page.evaluate(async ({ sessionId, text }) => {
  const api = window.sparkii;
  const sent = await api.promptSession(sessionId, text);
  for (let i = 0; i < 90; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const state = await api.getChatState(sessionId).catch(() => null);
    if (state && state.state && state.state.isStreaming === false) break;
  }
  return sent;
}, { sessionId: created.sessionId, text });

say('2) first turn (healthy):', JSON.stringify(await turn('质量奖罚制度怎么规定？')));
say('   status:', brief(await status(page)));
say('3) admin revoke:', sql(`update client_session set revoked_at=now(3), revoke_reason='revoked_by_admin' where user_id=(select id from user where email='${EMAIL}') and revoked_at is null;`).out.trim() || 'row updated');
await page.waitForTimeout(1000);
say('4) second turn on the same session (ticket still in memory):', JSON.stringify(await turn('再查一次质量保证金')));
await page.waitForTimeout(2000);
say('   status after the tool call:', brief(await status(page)));
await shot(page, '19-revoked-tool-error');

// What the runtime recorded for that tool call is the tool-level answer.
const sessionFile = readdirSync(join(dataDir, 'pi-agent', 'sessions'))
  .filter((f) => f.includes(created.sessionId))
  .map((f) => join(dataDir, 'pi-agent', 'sessions', f))[0];
const lines = readFileSync(sessionFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const toolResults = lines.filter((l) => l?.message?.role === 'toolResult');
say(`5) tool results recorded: ${toolResults.length}`);
for (const entry of toolResults) {
  say('   ' + JSON.stringify(entry.message.content).slice(0, 300));
  say('   isError:', entry.message.isError, '| toolName:', entry.message.toolName);
}
const pageText = await page.locator('body').innerText().catch(() => '');
say('   transcript mentions the platform session:', /PLATFORM_SESSION_EXPIRED|登录已失效|撤销/.test(pageText));
say('   transcript excerpt:\n' + pageText.split('\n').filter((l) => /PLATFORM|登录|撤销|失效|知识/.test(l)).slice(0, 10).join('\n'));
await app.close();
stub.kill();
