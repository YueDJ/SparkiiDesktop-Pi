// Shared helpers for the real-machine acceptance runs (Playwright + real Electron).
// Evidence only: nothing here is imported by the app.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = dirname(fileURLToPath(import.meta.url));
// …/apps/desktop/scripts/acceptance-real → …/apps/desktop
export const desktopDir = join(here, '..', '..');
export const repoRoot = join(desktopDir, '..', '..');
// Resolve Playwright from the desktop workspace.
const desktopRequire = createRequire(join(desktopDir, 'package.json'));
export const { _electron: electron } = desktopRequire('@playwright/test');
/** Run artifacts (screenshots + transcripts). Overridable so CI keeps them apart. */
export const artifactDir = process.env.ACCEPTANCE_ARTIFACTS || join(repoRoot, '.acceptance-out');
export const shotDir = join(artifactDir, 'shots');

// ── target: local stack (default) or a real remote deployment ──────────────
// --target=remote points every scenario at PLATFORM_URL (default http://1.94.55.61)
// and skips the local-stack certificate assumption. Local-only scenarios (DB/admin
// actions) are skipped by run.mjs when the target is remote.
export const targetArg = process.argv.find((a) => a.startsWith('--target='));
export const platformTarget = (process.env.PLATFORM_TARGET || (targetArg ? targetArg.slice('--target='.length) : 'local')).toLowerCase();
export const targetIsRemote = platformTarget === 'remote';
export const platformUrl = process.env.PLATFORM_URL
  || (targetIsRemote ? 'http://1.94.55.61' : 'https://127.0.0.1');

/** The local stack uses a self-signed certificate; a deployment uses the corporate CA. */
export const caPath = process.env.ACCEPTANCE_CA
  || (targetIsRemote ? '' : join(artifactDir, 'certs', 'ca.pem'));

export function writeArtifact(name, text) {
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(join(artifactDir, name), text, 'utf8');
  return join(artifactDir, name);
}

mkdirSync(shotDir, { recursive: true });

// ── checks: a scenario fails loudly instead of printing evidence only ──────
export const failures = [];
export function check(label, ok, detail = '') {
  say(`   ${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` :: ${detail}` : ''}`);
  if (!ok) failures.push(label);
  return ok;
}
export function reportChecks(scenario) {
  if (failures.length === 0) {
    say(`RESULT ${scenario}: PASS`);
    return;
  }
  say(`RESULT ${scenario}: FAIL (${failures.length}) -> ${failures.join(' | ')}`);
  process.exitCode = 1;
}

/** Fresh data directory per scenario; each run starts as a first start. */
export function freshDataDir(tag) {
  return mkdtempSync(join(tmpdir(), `accept-${tag}-`));
}

export function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function statOf(file) {
  try {
    const s = statSync(file);
    return { size: s.size, mtimeMs: s.mtimeMs, mtime: s.mtime.toISOString() };
  } catch {
    return null;
  }
}

export async function launchApp(dataDir, extraEnv = {}, extraArgs = []) {
  const app = await electron.launch({
    args: ['.', ...extraArgs], // load the app directory so app.getVersion() is the app's own version
    cwd: desktopDir,
    env: {
      ...process.env,
      SPARKII_DATA_DIR: dataDir,
      ...(caPath && existsSync(caPath) ? { NODE_EXTRA_CA_CERTS: caPath } : {}),
      ...extraEnv,
    },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return { app, page };
}

/** The whole driver log doubles as the evidence transcript. */
export function say(...parts) {
  const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ');
  console.log(line);
}

export async function shot(page, name) {
  const file = join(shotDir, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  say(`  [shot] ${file}`);
  return file;
}

export async function status(page) {
  return page.evaluate(() => window.sparkii.platformStatus());
}

/** Wait until the platform status satisfies the predicate, or fail with the last status. */
export async function waitStatus(page, predicate, timeoutMs = 15000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await status(page);
    if (predicate(last)) return last;
    await page.waitForTimeout(250);
  }
  throw new Error(`status did not settle: ${JSON.stringify(last)}`);
}

export function brief(s) {
  return {
    state: s.state,
    blocked: s.blocked,
    notice: s.notice,
    failure: s.failure,
    firstRun: s.firstRun,
    baseUrl: s.baseUrl,
    email: s.email,
    datasets: (s.datasets ?? []).length,
    tenderRadar: s.features?.tenderRadar,
    requiredVersion: s.requiredVersion,
    revokedAt: s.revokedAt,
    expiresAt: s.expiresAt,
  };
}

/** Counters of every HTTP call the main process makes (installed before the first request). */
export const INSTALL_TRACE = () => {
  const g = globalThis;
  if (g.__acceptTrace) return g.__acceptTrace.length;
  const rows = [];
  g.__acceptTrace = rows;
  const real = g.fetch;
  g.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    const row = { at: Date.now(), url: String(url), method: init.method || (input && input.method) || 'GET' };
    rows.push(row);
    try {
      const res = await real(input, init);
      row.status = res.status;
      return res;
    } catch (error) {
      row.error = error && error.message ? error.message : String(error);
      throw error;
    }
  };
  return 0;
};

export const READ_TRACE = () => {
  const rows = globalThis.__acceptTrace || [];
  return rows.map((r) => ({ at: r.at, method: r.method, url: r.url, status: r.status, error: r.error }));
};

// ── platform-side helpers (the stack lives in WSL) ─────────────────────────
import { spawnSync } from 'node:child_process';

export function sh(command, timeoutMs = 120000) {
  const result = spawnSync('wsl.exe', ['-e', 'bash', '-lc', command], { encoding: 'utf8', timeout: timeoutMs });
  return { code: result.status, out: (result.stdout || '') + (result.stderr || '') };
}

export function sql(query) {
  const escaped = query.replace(/"/g, '\\"');
  return sh(`docker exec docker-mysql-1 mysql -uroot -pinfini_rag_flow rag_flow -N -e "${escaped}" 2>&1 | grep -v 'Using a password'`);
}

export function accessLog() {
  return sh('docker exec docker-ragflow-cpu-1 tail -n 400 /var/log/nginx/access.log 2>&1');
}

export async function loginThroughGate(page, { base, email, password }) {
  await page.waitForSelector('[data-testid=platform-gate]', { timeout: 60000 });
  // A remembered deployment shows the address as a row with 修改 instead of an input.
  const addressInput = page.locator('input[name=platform-address]');
  if (await addressInput.isVisible().catch(() => false)) await addressInput.fill(base);
  else say('   address prefilled from the last login (input collapsed)');
  await page.fill('input[name=username]', email);
  await page.fill('input[name=password]', password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  return waitStatus(page, (s) => s.state === 'live' || s.state === 'degraded' || s.blocked || s.state === 'revoked' || s.state === 'expired', 40000);
}

export async function openSettings(page) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.keyboard.press('Control+k');
    await page.waitForTimeout(600);
    const command = page.getByText('打开设置', { exact: true }).first();
    if (await command.isVisible().catch(() => false)) {
      await command.click();
      await page.waitForTimeout(1000);
      if (await page.getByText('模型与知识', { exact: true }).first().isVisible().catch(() => false)) return true;
    } else {
      await page.keyboard.press('Escape');
    }
  }
  return false;
}

export async function openKnowledgePane(page) {
  const opened = await openSettings(page);
  if (!opened) return '<settings did not open>';
  await page.getByText('知识与数据', { exact: true }).last().click({ timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1200);
  return page.locator('[data-testid=platform-kb-section]').innerText().catch(() => '<no platform-kb-section>');
}

// ── stack control helpers ────────────────────────────────────────────────────
// Waiting on `docker ps` text is not enough: `docker stop` is graceful (the
// container can answer for another 20-30s) and `docker start` on a stopping
// container can be a no-op. Those races made an earlier run look like "the app
// cannot recover from a network outage" when it recovered on the first retry.
export function dockerRunning(name = 'docker-ragflow-cpu-1') {
  return sh(`docker inspect ${name} --format '{{.State.Running}}'`, 60000).out.trim() === 'true';
}

/** The same path the app uses: HTTPS from the host, trusting the test CA. */
export async function platformHealth(url, caFile) {
  const { get } = await import('node:https');
  const { readFileSync: read, existsSync } = await import('node:fs');
  const ca = caFile && existsSync(caFile) ? read(caFile) : undefined;
  return new Promise((resolve) => {
    const req = get(`${url}/api/v1/system/healthz`, ca ? { ca } : {}, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', () => resolve(0));
    req.setTimeout(5000, () => { req.destroy(); resolve(0); });
  });
}

export async function waitForStack({ up, timeoutMs = 120000, caFile, url }) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const running = dockerRunning();
    if (running === up) {
      if (!up) return true;
      if ((await platformHealth(url, caFile)) === 200) return true;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

/** Read a secret from a file (never echoed). Missing file -> empty string. */
export function readSecret(file) {
  if (!file) return '';
  try { return readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

/**
 * Credentials for one role. Never put a password on the command line or in chat:
 *   PLATFORM_ACCOUNTS_FILE=/path/accounts.json  { "sales": { "email": "...", "passwordFile": "..." }, "plain": {...} }
 * or PLATFORM_<ROLE>_EMAIL / PLATFORM_<ROLE>_PASSWORD / *_FILE.
 * Roles used by the suite: default, b, sales, plain.
 */
export function account(role = 'default') {
  const roleUp = role === 'default' ? '' : `${role.toUpperCase()}_`;
  const accountsFile = process.env.PLATFORM_ACCOUNTS_FILE;
  if (accountsFile) {
    try {
      const all = JSON.parse(readFileSync(accountsFile, 'utf8'));
      const entry = all[role] || (role === 'default' ? all.default : null);
      if (entry) {
        return {
          email: entry.email || readSecret(entry.emailFile),
          password: entry.password || readSecret(entry.passwordFile),
        };
      }
    } catch { /* fall through to env */ }
  }
  const envEmail = process.env[`PLATFORM_${roleUp}EMAIL`] || readSecret(process.env[`PLATFORM_${roleUp}EMAIL_FILE`]);
  const envPassword = process.env[`PLATFORM_${roleUp}PASSWORD`] || readSecret(process.env[`PLATFORM_${roleUp}PASSWORD_FILE`]);
  const fallbackEmail = role === 'default' ? 'radar-verify@local.test' : '';
  const fallbackPassword = role === 'default' ? 'CredInt!2026' : '';
  return { email: envEmail || fallbackEmail, password: envPassword || fallbackPassword };
}

/** Fill the first-start gate (if present) and wait for a settled platform state. */
export async function loginIfNeeded(page, opts = {}) {
  const creds = account(opts.role || 'default');
  const base = opts.base || platformUrl;
  const email = opts.email || creds.email;
  const password = opts.password || creds.password;
  const gate = await page.$('[data-testid=platform-gate]');
  if (!gate) return null;
  // 回访机器的地址是折叠的：此时没有 platform-address 输入框，不要硬填。
  const address = page.locator('input[name=platform-address]');
  if (await address.count() > 0 && await address.first().isVisible().catch(() => false)) {
    await address.fill(base);
  }
  await page.fill('input[name=username]', email);
  await page.fill('input[name=password]', password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  return waitStatus(page, (s) => s.state === 'live' || s.state === 'degraded' || Boolean(s.blocked), 30000);
}

/** Open the account drawer and return its dialog locator. */
export async function openAccountDrawer(page) {
  await page.getByTitle('账号').click();
  const dialog = page.getByRole('dialog', { name: '账号' });
  await dialog.waitFor({ timeout: 15000 });
  return dialog;
}

/** Open settings → knowledge pane (the renamed "知识与数据" in plan v8 step 7). */
export async function openKnowledgeSettings(page) {
  const opened = await openSettings(page);
  if (!opened) throw new Error('settings did not open');
  await page.getByText('知识与数据', { exact: true }).first().click({ timeout: 15000 });
  await page.waitForTimeout(1200);
}
