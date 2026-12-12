#!/usr/bin/env node
// One command for the real-machine acceptance suite.
//
//   pnpm --filter @sparkii/desktop acceptance:real              # everything
//   pnpm --filter @sparkii/desktop acceptance:real -- --only=3,4  # selected
//
// The suite drives the real Electron app (Playwright `_electron`, main + renderer)
// against the local platform stack and asserts what the design's D-items require.
// It is deliberately not a unit test: the 2026-12-11 round found a knowledge-body
// leak that every unit test passed through.
//
// Preconditions it refuses to fake:
//   · the stack answers {PLATFORM_URL}/api/v1/system/healthz with 200
//   · dist-electron and dist are newer than the sources they were built from
// Anything missing prints the command that fixes it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { get } from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactDir, desktopDir, say } from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PLATFORM_URL = process.env.PLATFORM_URL || 'https://127.0.0.1';
const CA = process.env.ACCEPTANCE_CA;

const SCENARIOS = [
  { id: '1', file: '09-local-agent.mjs', title: 'gate dismissed -> local agent answers, no platform session' },
  { id: '2', file: '01-gate-login.mjs', title: 'first-start gate, login, bootstrap, no plaintext credential' },
  { id: '3', file: '02-revoke-relogin.mjs', title: 'revoke: no reload, no retries, revoked copy, re-login audit' },
  { id: '4', file: '03-access-version-offline.mjs', title: 'access switch, platform unreachable, recovery' },
  { id: '5', file: '04-access-page-version.mjs', title: 'closed deployment / version gate: full-page blocks' },
  { id: '6', file: '06-knowledge-nocache.mjs', title: 'knowledge retrieval: real tool call, no body on disk' },
  // Plan v8 §4.1: identity/address, dataset parity, radar ticket, managed invisibility,
  // account switch, rollback state. 12 also covers acceptance 15 (stale file baseUrl).
  { id: '7', file: '10-identity-and-address.mjs', title: 'drawer: platform identity + platform origin, no 9380 / API-key badge' },
  { id: '8', file: '11-dataset-parity.mjs', title: 'QA dataset ids === platformStatus dataset ids' },
  { id: '9', file: '12-radar-origin.mjs', title: 'radar requests reach the platform origin despite a stale file baseUrl' },
  { id: '10', file: '13-managed-invisible.mjs', title: 'managed (live and logged-out): no manual address/key, no mock/live' },
  { id: '11', file: '14-switch-account.mjs', title: 'account switch follows identity + datasets (needs PLATFORM_EMAIL_B)' },
  { id: '12', file: '15-rollback-managed.mjs', title: 'lost ticket keeps managed state and the old key stays blocked' },
  { id: '13', file: '16-supersede.mjs', title: 'legacy supersede runs once, disables old files, stays idempotent' },
];

function health(url) {
  return new Promise((resolve) => {
    const options = CA && existsSync(CA) ? { ca: readFileSync(CA) } : {};
    const req = get(`${url}/api/v1/system/healthz`, options, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', () => resolve(0));
    req.setTimeout(5000, () => { req.destroy(); resolve(0); });
  });
}

function newestSourceMtime() {
  let newest = 0;
  for (const root of [join(desktopDir, 'electron'), join(desktopDir, 'src'), join(desktopDir, 'shared')]) {
    if (!existsSync(root)) continue;
    const stack = [root];
    while (stack.length) {
      const current = stack.pop();
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const p = join(current, entry.name);
        if (entry.isDirectory()) { stack.push(p); continue; }
        if (!/\.(ts|tsx|mjs|css)$/.test(entry.name)) continue;
        const mtime = statSync(p).mtimeMs;
        if (mtime > newest) newest = mtime;
      }
    }
  }
  return newest;
}

function staleBuild() {
  const built = [join(desktopDir, 'dist-electron', 'main', 'index.js'), join(desktopDir, 'dist', 'index.html')];
  const missing = built.filter((file) => !existsSync(file));
  if (missing.length) return `missing ${missing.map((f) => f.slice(desktopDir.length + 1)).join(', ')}`;
  const builtAt = Math.min(...built.map((file) => statSync(file).mtimeMs));
  return newestSourceMtime() > builtAt ? 'sources are newer than the built app' : '';
}

const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const only = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',').map((s) => s.trim())) : null;
const selected = SCENARIOS.filter((s) => !only || only.has(s.id));

mkdirSync(artifactDir, { recursive: true });
say(`artifacts: ${artifactDir}`);
say(`platform:  ${PLATFORM_URL}`);

const status = await health(PLATFORM_URL);
if (status !== 200) {
  say(`\nREFUSING TO RUN: ${PLATFORM_URL}/api/v1/system/healthz -> ${status || 'no answer'}`);
  say('Start the local stack first (platform repo: docs/design/platform-unify/LOCAL-STACK-RADAR.md)');
  say('and point ACCEPTANCE_CA at its certificate if it is self-signed.');
  process.exit(2);
}

const stale = staleBuild();
if (stale) {
  say(`\nREFUSING TO RUN: ${stale}`);
  say('Build the app first:  pnpm --filter @sparkii/desktop build:renderer && pnpm --filter @sparkii/desktop build:main');
  process.exit(2);
}

const results = [];
for (const scenario of selected) {
  say(`\n=== [${scenario.id}] ${scenario.title}`);
  const started = Date.now();
  const run = spawnSync(process.execPath, [join(here, scenario.file)], {
    cwd: desktopDir,
    env: { ...process.env, PLATFORM_URL },
    encoding: 'utf8',
  });
  const output = `${run.stdout || ''}${run.stderr || ''}`;
  process.stdout.write(output);
  const transcript = join(artifactDir, `log-${scenario.id}-${scenario.file.replace('.mjs', '')}.txt`);
  writeFileSync(transcript, `${scenario.title}\n${output}`);
  say(`   transcript: ${transcript} (${Math.round((Date.now() - started) / 1000)}s)`);
  results.push({ ...scenario, ok: run.status === 0 && !/RESULT .*: FAIL/.test(output), seconds: Math.round((Date.now() - started) / 1000) });
}

say('\n=== summary');
for (const r of results) say(`  ${r.ok ? 'PASS' : 'FAIL'} [${r.id}] ${r.title} (${r.seconds}s)`);
const failed = results.filter((r) => !r.ok).length;
say(failed === 0 ? `\n${results.length}/${results.length} scenarios passed` : `\n${failed} scenario(s) failed`);
process.exit(failed === 0 ? 0 : 1);
