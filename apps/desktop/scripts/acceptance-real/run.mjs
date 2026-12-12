#!/usr/bin/env node
// One command for the real-machine acceptance suite.
//
//   pnpm --filter @sparkii/desktop acceptance:real                         # local stack
//   pnpm --filter @sparkii/desktop acceptance:real -- --target=remote      # http://1.94.55.61
//   pnpm --filter @sparkii/desktop acceptance:real -- --only=0             # reachability probe
//
// Remote runs talk to a real deployment (and may create records); local-only
// scenarios (DB/admin switches, device revoke) are skipped there.
//
// The suite drives the real Electron app (Playwright `_electron`, main + renderer).
// It is deliberately not a unit test: the 2026-12-11 round found a knowledge-body
// leak that every unit test passed through.
//
// Preconditions it refuses to fake:
//   · the target answers {PLATFORM_URL}/api/v1/system/healthz with 200
//   · dist-electron and dist are newer than the sources they were built from
//     (only when a selected scenario needs the app; the probe does not)
// Anything missing prints the command that fixes it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactDir, caPath, desktopDir, platformTarget, platformUrl, say, targetIsRemote } from './lib.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PLATFORM_URL = platformUrl;
const CA = caPath;

const SCENARIOS = [
  { id: '0', file: '00-target-probe.mjs', title: 'target reachable: healthz + public_key + bootstrap 401', needsApp: false },
  { id: '1', file: '09-local-agent.mjs', title: 'gate dismissed -> local agent answers, no platform session' },
  { id: '2', file: '01-gate-login.mjs', title: 'first-start gate, login, bootstrap, no plaintext credential' },
  { id: '3', file: '02-revoke-relogin.mjs', title: 'revoke: no reload, no retries, revoked copy, re-login audit', localOnly: true },
  { id: '4', file: '03-access-version-offline.mjs', title: 'access switch, platform unreachable, recovery', localOnly: true },
  { id: '5', file: '04-access-page-version.mjs', title: 'closed deployment / version gate: full-page blocks', localOnly: true },
  { id: '6', file: '06-knowledge-nocache.mjs', title: 'knowledge retrieval: real tool call, no body on disk' },
  // Plan v8 §4.1: identity/address, dataset parity, radar ticket, managed invisibility,
  // account switch, rollback state. 12 also covers acceptance 15 (stale file baseUrl).
  { id: '7', file: '10-identity-and-address.mjs', title: 'drawer: platform identity + platform origin, no 9380 / API-key badge' },
  { id: '8', file: '11-dataset-parity.mjs', title: 'QA dataset ids === platformStatus dataset ids' },
  { id: '9', file: '12-radar-origin.mjs', title: 'radar requests reach the platform origin despite a stale file baseUrl' },
  { id: '10', file: '13-managed-invisible.mjs', title: 'managed (live and logged-out): no manual address/key, no mock/live' },
  { id: '11', file: '14-switch-account.mjs', title: 'account switch follows identity + datasets (needs PLATFORM_ACCOUNTS_FILE)', localOnly: false },
  { id: '12', file: '15-rollback-managed.mjs', title: 'lost ticket keeps managed state and the old key stays blocked' },
  { id: '13', file: '16-supersede.mjs', title: 'legacy supersede runs once, disables old files, stays idempotent' },
  { id: '14', file: '17-permissions.mjs', title: 'two-account permission matrix: 403 FORBIDDEN / reads 200 / no role gate on writes', needsApp: false },
  { id: '15', file: '18-owner-legacy-file.mjs', title: 'owner repro: public-cleartext legacy radar file still reaches the platform and lists tenders' },
];

function health(url) {
  return new Promise((resolve) => {
    const options = CA && existsSync(CA) && url.startsWith('https:') ? { ca: readFileSync(CA) } : {};
    const request = (url.startsWith('http://') ? httpGet : httpsGet)(`${url}/api/v1/system/healthz`, options, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    request.on('error', () => resolve(0));
    request.setTimeout(5000, () => { request.destroy(); resolve(0); });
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
const requested = SCENARIOS.filter((s) => !only || only.has(s.id));
const skipped = [];
const selected = requested.filter((scenario) => {
  // Local-only scenarios mutate the local stack's DB (revoke / access switch / min version).
  // They must never run against a real deployment.
  if (targetIsRemote && scenario.localOnly) {
    skipped.push(scenario);
    return false;
  }
  return true;
});

mkdirSync(artifactDir, { recursive: true });
say(`artifacts: ${artifactDir}`);
say(`target:    ${platformTarget}`);
say(`platform:  ${PLATFORM_URL}`);
if (targetIsRemote) {
  say('REMOTE TARGET: scenarios run against a real deployment. Local-only scenarios are skipped;');
  say('use temporary accounts, do not run destructive actions, and keep records identifiable for cleanup.');
}

const status = await health(PLATFORM_URL);
if (status !== 200) {
  say(`\nREFUSING TO RUN: ${PLATFORM_URL}/api/v1/system/healthz -> ${status || 'no answer'}`);
  if (targetIsRemote) {
    say('Check the remote deployment address: --target=remote [PLATFORM_URL=http://1.94.55.61]');
  } else {
    say('Start the local stack first (platform repo: docs/design/platform-unify/LOCAL-STACK-RADAR.md)');
    say('and point ACCEPTANCE_CA at its certificate if it is self-signed.');
  }
  process.exit(2);
}

// The reachability probe is HTTP-only; do not demand a build for it.
if (selected.some((scenario) => scenario.needsApp !== false)) {
  const stale = staleBuild();
  if (stale) {
    say(`\nREFUSING TO RUN: ${stale}`);
    say('Build the app first:  pnpm --filter @sparkii/desktop build:renderer && pnpm --filter @sparkii/desktop build:main');
    process.exit(2);
  }
} else {
  say('build check skipped: selected scenarios do not launch the app');
}

const results = [];
for (const scenario of selected) {
  say(`\n=== [${scenario.id}] ${scenario.title}`);
  const started = Date.now();
  const run = spawnSync(process.execPath, [join(here, scenario.file)], {
    cwd: desktopDir,
    env: {
      ...process.env,
      PLATFORM_URL,
      PLATFORM_TARGET: platformTarget,
      ...(CA && existsSync(CA) ? { NODE_EXTRA_CA_CERTS: CA } : {}),
    },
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
for (const s of skipped) say(`  SKIP [${s.id}] ${s.title} (local-only scenario, target=${platformTarget})`);
const failed = results.filter((r) => !r.ok).length;
say(failed === 0
  ? `\n${results.length}/${results.length} scenarios passed${skipped.length ? ` (${skipped.length} skipped)` : ''}`
  : `\n${failed} scenario(s) failed`);
process.exit(failed === 0 ? 0 : 1);
