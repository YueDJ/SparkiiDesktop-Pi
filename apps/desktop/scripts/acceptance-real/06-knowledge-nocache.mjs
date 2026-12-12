// Item 4 (hard requirement) + item 6's tool-level error: run a real knowledge
// retrieval inside the app, then prove that no document body reached the disk.
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { freshDataDir, launchApp, say, shot, status, waitStatus, brief, loginThroughGate, here, sql, artifactDir, check, reportChecks } from './lib.mjs';

const BASE = process.env.PLATFORM_URL || 'https://127.0.0.1';
const EMAIL = process.env.PLATFORM_EMAIL || 'radar-verify@local.test';
const PASSWORD = process.env.PLATFORM_PASSWORD || 'CredInt!2026';
const DATASET = process.env.DATASET_ID || 'bfb09d74ac2911f1a0d595ceebdf8481';

const stubLog = join(artifactDir, 'stub-model.log');
const stub = spawn(process.execPath, [join(here, 'stub-model.mjs')], {
  env: { ...process.env, STUB_LOG: stubLog },
  stdio: 'inherit',
});
await new Promise((r) => setTimeout(r, 800));

const dataDir = freshDataDir('kb');
say(`dataDir=${dataDir}`);
const { app, page } = await launchApp(dataDir);
await loginThroughGate(page, { base: BASE, email: EMAIL, password: PASSWORD });
await waitStatus(page, (s) => s.state === 'live', 30000);
say('0) live:', brief(await status(page)));

// Point the model route at the deterministic stub, through the same IPC the
// settings page uses (it persists providers, the key and models.json).
const saved = await page.evaluate(async () => window.sparkii.saveSettings({
  activeProviderId: 'deepseek',
  defaultModel: 'deepseek-v4-flash',
  providers: [{ id: 'deepseek', name: 'DeepSeek (stub)', baseUrl: 'http://127.0.0.1:8899/v1', api: 'openai-completions' }],
  apiKey: 'stub-key',
}));
say('1) model route configured:', JSON.stringify(saved));
// The app only writes baseUrl + api; the runtime also needs the model entry to
// exist under this provider id, so the stub model is declared here (test-only).
{
  const modelsFile = join(dataDir, 'pi-agent', 'models.json');
  const config = JSON.parse(readFileSync(modelsFile, 'utf8'));
  config.providers.deepseek = { ...config.providers.deepseek, models: [{ id: 'deepseek-v4-flash', name: 'stub', contextWindow: 128000, maxTokens: 4096 }] };
  writeFileSync(modelsFile, JSON.stringify(config, null, 2));
  say('   models.json providers:', JSON.stringify(Object.keys(config.providers)), 'deepseek models:', JSON.stringify(config.providers.deepseek.models));
}

const created = await page.evaluate(async (datasetId) => {
  const api = window.sparkii;
  const session = await api.openAgentWithContext('knowledge-qa', {});
  if (!session?.ok) return { step: 'openAgentWithContext', session };
  const knowledge = await api.setSessionKnowledge(session.sessionId, { mode: 'ids', datasetIds: [datasetId] });
  return { step: 'ok', sessionId: session.sessionId, knowledge };
}, DATASET);
say('2) session:', JSON.stringify(created));
if (created.step !== 'ok') {
  say('   aborting: could not open a knowledge session');
  await app.close();
  stub.kill();
  process.exit(1);
}

const answer = await page.evaluate(async (sessionId) => {
  const api = window.sparkii;
  const sent = await api.promptSession(sessionId, '质量奖罚制度里关于奖罚的条款是怎么规定的？');
  // Wait for the runtime to finish the turn.
  for (let i = 0; i < 120; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const state = await api.getChatState(sessionId).catch(() => null);
    if (state && state.state && state.state.isStreaming === false) break;
  }
  const detail = await api.openChatSession(sessionId).catch(() => null);
  return { sent, detail: detail ? Object.keys(detail) : null };
}, created.sessionId);
say('3) prompt sent:', JSON.stringify(answer.sent));

await page.waitForTimeout(3000);
await shot(page, '18-knowledge-answer');
const pageText = await page.locator('body').innerText().catch(() => '');
say('   transcript shows 命中/citations:', /命中|出处|引用/.test(pageText));
say('   transcript excerpt:\n' + pageText.split('\n').filter((l) => /命中|段|正文|奖罚|五不施工|制度/.test(l)).slice(0, 12).join('\n'));

say('4) transcript / disk checks');
check('the answer renders the citation summary', /命中 \d+ 段 · 正文需在线重取/.test(pageText), pageText.split('\n').find((l) => /命中/.test(l)) || '');
await app.close();
stub.kill();

// The hard requirement: a real returned fragment must have zero hits on disk.
const grep = spawnSync(process.execPath, [join(here, '07-grep-nocache.mjs'), dataDir], { encoding: 'utf8' });
process.stdout.write(grep.stdout || '');
const fragmentLines = (grep.stdout || '').split('\n').filter((l) => /fragment .* -> \d+ file/.test(l));
check('every retrieved fragment has 0 hits under dataDir', fragmentLines.length > 0 && fragmentLines.every((l) => /-> 0 file/.test(l)), fragmentLines.join(' | '));
// The jsonl line is escaped inside the transcript, hence the optional backslashes.
check('the recorded tool result carries counts + metadata only', /\\?"redacted\\?":true/.test(grep.stdout || '') && /\\?"hits\\?":\d+/.test(grep.stdout || ''));
reportChecks('06-knowledge-nocache');
