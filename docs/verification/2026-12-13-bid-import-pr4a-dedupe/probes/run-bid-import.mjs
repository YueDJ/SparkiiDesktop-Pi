// Real-device acceptance probe for "雷达商机 → 标书写作 导入".
// Evidence only: lives under .e2e/, never imported by the app, product code untouched.
//
//   node .e2e/probe/run-bid-import.mjs --phase=mock
//   node .e2e/probe/run-bid-import.mjs --phase=real
//   node .e2e/probe/run-bid-import.mjs --phase=failure
//
// Writes .evidence/bid-import-<phase>/evidence.json + shots/*.png + log.txt.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const worktree = resolve('.');
const desktopDir = join(worktree, 'apps', 'desktop');
const req = createRequire(join(desktopDir, 'package.json'));
const { _electron: electron } = req('@playwright/test');
const Database = req('better-sqlite3');

const phaseArg = process.argv.find((a) => a.startsWith('--phase='));
const phase = phaseArg ? phaseArg.slice('--phase='.length) : 'mock';
const tagArg = process.argv.find((a) => a.startsWith('--tag='));
const tag = tagArg ? `-${tagArg.slice('--tag='.length)}` : '';
const evidenceRoot = join(worktree, '.evidence', `bid-import-${phase}${tag}`);
const shotDir = join(evidenceRoot, 'shots');
mkdirSync(shotDir, { recursive: true });

const config = {
  mock: { dataDir: join(worktree, '.e2e', `data-mock${tag}`), documents: join(worktree, '.e2e', `documents-mock${tag}`), skipLogin: true },
  real: { dataDir: join(worktree, '.e2e', `data-real${tag}`), documents: join(worktree, '.e2e', `documents-real${tag}`), skipLogin: false },
  failure: { dataDir: join(worktree, '.e2e', `data-failure${tag}`), documents: join(worktree, '.e2e', `documents-failure${tag}`), skipLogin: true },
}[phase];
if (!config) throw new Error(`unknown phase ${phase}`);
mkdirSync(config.dataDir, { recursive: true });
mkdirSync(config.documents, { recursive: true });
mkdirSync(join(config.dataDir, 'external-services'), { recursive: true });

// Radar transport: mock demo tenders for controlled runs; the real run keeps the
// owner-copied platform ticket and talks to the platform.
if (phase !== 'real') {
  writeFileSync(join(config.dataDir, 'external-services', 'tender-radar.json'), JSON.stringify({ mode: 'mock' }));
}

const redirectLog = join(evidenceRoot, 'documents-redirect.log');
const dialogLog = join(evidenceRoot, 'native-dialogs.log');
const runLog = join(evidenceRoot, 'log.txt');
writeFileSync(runLog, '');
const out = { phase, tag, startedAt: new Date().toISOString(), steps: [], checks: [], shots: [], console: [], facts: {} };
const say = (msg) => {
  const line = typeof msg === 'string' ? msg : JSON.stringify(msg);
  console.log(line);
  out.steps.push(line);
  appendFileSync(runLog, `${line}\n`);
};
const check = (label, ok, detail = '') => {
  out.checks.push({ label, ok: Boolean(ok), detail });
  say(`CHECK ${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` :: ${detail}` : ''}`);
  return Boolean(ok);
};
const shot = async (page, name) => {
  const file = join(shotDir, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  out.shots.push(file);
  say(`[shot] ${file}`);
  return file;
};

function sqlite(file) {
  return new Database(file, { readonly: true, fileMustExist: true });
}
function countSessions(profileId) {
  const db = sqlite(join(config.dataDir, 'sessions.db'));
  try {
    return db.prepare('select count(*) c from chat_sessions where profile_id = ?').get(profileId).c;
  } finally { db.close(); }
}
function bidWritingSessions() {
  const db = sqlite(join(config.dataDir, 'sessions.db'));
  try {
    return db.prepare("select id, profile_id, workspace_path, pi_session_file, created_at from chat_sessions where profile_id = 'bid-writing'").all();
  } finally { db.close(); }
}
function auditSince(ts) {
  const file = join(config.dataDir, 'audit.db');
  if (!existsSync(file)) return [];
  const db = sqlite(file);
  try {
    return db.prepare('select ts, actor, action, resource, decision, payload_summary, session_id from audit where ts >= ? and action like ? order by ts').all(ts, 'connector.target.%');
  } finally { db.close(); }
}
/** Every project.json under the (redirected) documents root for one agent. */
function projectsFor(agentId) {
  const root = join(config.documents, 'Sparkii', 'workspaces', agentId);
  const found = [];
  if (!existsSync(root)) return found;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(root, entry.name, 'project.json');
    if (!existsSync(file)) continue;
    let project = null;
    try { project = JSON.parse(readFileSync(file, 'utf8')); } catch { /* unreadable */ }
    const noteFile = join(root, entry.name, 'input', '来源-招标雷达.md');
    const note = existsSync(noteFile) ? readFileSync(noteFile, 'utf8') : '';
    const idMatch = note.match(/- 商机 id：(.+)/);
    found.push({
      dir: entry.name,
      file,
      mtime: statSync(file).mtimeMs,
      name: project?.name,
      client: project?.client,
      deadline: project?.deadline,
      status: project?.status,
      targetTenderId: idMatch ? idMatch[1].trim() : null,
      hasSourceNote: Boolean(note),
    });
  }
  return found;
}

const app = await electron.launch({
  args: ['-r', join(worktree, '.e2e', 'probe', 'documents-redirect.cjs'), '.'],
  cwd: desktopDir,
  env: {
    ...process.env,
    SPARKII_DATA_DIR: config.dataDir,
    SPARKII_E2E_DOCUMENTS: config.documents,
    SPARKII_E2E_DOCUMENTS_LOG: redirectLog,
    SPARKII_E2E_DIALOG_LOG: dialogLog,
  },
});
const page = await app.firstWindow();
page.on('console', (msg) => {
  const text = `${msg.type()}: ${msg.text()}`;
  out.console.push(text);
  appendFileSync(runLog, `[renderer] ${text}\n`);
});
page.on('pageerror', (err) => {
  out.console.push(`pageerror: ${err.message}`);
  appendFileSync(runLog, `[pageerror] ${err.message}\n`);
});
await page.waitForLoadState('domcontentloaded');
await page.waitForTimeout(2500);

const bodyText = () => page.locator('body').innerText().catch(() => '');
const sessionsBefore = (() => { try { return countSessions('bid-writing'); } catch { return null; } })();
const projectsBefore = projectsFor('bid-writing').length;
const startedTs = Date.now();
out.facts.sessionsBefore = sessionsBefore;
out.facts.projectsBefore = projectsBefore;

try {
  if (config.skipLogin) {
    const gate = page.locator('[data-testid=platform-gate]');
    if (await gate.count()) {
      await page.getByRole('button', { name: '先不登录，只用本地 Agent' }).click();
      await page.waitForTimeout(2500);
      say('dismissed the first-start platform gate (local-only)');
    }
  }
  out.facts.platformStatus = await page.evaluate(() => window.sparkii.platformStatus()).catch((e) => ({ error: String(e) }));
  say(`platform status: state=${out.facts.platformStatus?.state} baseUrl=${out.facts.platformStatus?.baseUrl} radar=${out.facts.platformStatus?.features?.tenderRadar}`);

  // ── open the radar and pick a team tender whose import slot is usable ──
  await page.getByTestId('agent-nav-tender-radar').click({ timeout: 20000 });
  await page.waitForSelector('[data-testid=tender-radar]', { timeout: 40000 });
  await page.waitForFunction(() => document.querySelectorAll('table.tender-table tbody tr').length > 0, null, { timeout: 90000 });
  const rows = page.locator('table.tender-table tbody tr');
  const rowCount = await rows.count();
  say(`radar rows: ${rowCount}`);
  let selectedRow = -1;
  for (let i = 0; i < Math.min(rowCount, 10); i += 1) {
    const view = rows.nth(i).locator('button[aria-label^="查看 "]').first();
    if (!(await view.count())) continue;
    await view.click();
    await page.waitForTimeout(900);
    const slot = page.getByTestId('bid-import-slot');
    if ((await slot.count()) && (await slot.isEnabled().catch(() => false))) { selectedRow = i; break; }
  }
  if (selectedRow < 0) throw new Error('no team tender exposed a usable import slot');
  say(`selected radar row #${selectedRow}`);
  out.facts.radarBodyBefore = (await bodyText()).slice(0, 1400);
  await shot(page, '1-before-click');

  if (phase === 'failure') {
    // Invalid transport ticket analog: no platform session in this data dir, so the
    // service now points at a dead origin and every platform call must fail honestly.
    writeFileSync(join(config.dataDir, 'external-services', 'tender-radar.json'),
      JSON.stringify({ mode: 'live', baseUrl: 'http://127.0.0.1:9', timeoutMs: 4000 }));
    say('broke the platform ticket route (mode=live, dead origin) before clicking');
  }

  const slot = page.getByTestId('bid-import-slot');
  const slotBefore = { text: (await slot.innerText()).trim(), state: await slot.getAttribute('data-state') };
  say(`import slot before click: ${JSON.stringify(slotBefore)}`);

  // ── one import click; capture the in-flight frame and the landing ──
  const timeline = [];
  await slot.click();
  const clickAt = Date.now();
  for (let i = 0; i < 260; i += 1) {
    const entry = await page.evaluate(() => {
      const root = document.querySelector('[data-testid=tender-radar]');
      const toast = root ? root.querySelector('.toast')?.textContent : null;
      const setup = document.body.innerText.includes('准备阶段 · 尚未开始写作');
      const slotEl = document.querySelector('[data-testid=bid-import-slot]');
      return { toast, setup, slotText: slotEl ? slotEl.textContent : null, body: document.body.innerText };
    });
    timeline.push({ ms: Date.now() - clickAt, toast: entry.toast, setup: entry.setup, slotText: entry.slotText });
    if (i === 3) await shot(page, '2-in-flight');
    if (entry.setup || (entry.toast && /没有|失败|拒绝|过期|拒绝|不可用|稍后/.test(entry.toast)) || Date.now() - clickAt > 25000) break;
    await page.waitForTimeout(100);
  }
  out.facts.timeline = timeline.slice(0, 40);
  const firstToast = timeline.find((t) => t.toast)?.toast ?? null;
  say(`first toast: ${JSON.stringify(firstToast)}`);
  await page.waitForTimeout(4000);
  await shot(page, '3-after-landing');
  const landingBody = await bodyText();
  out.facts.landingBody = landingBody.slice(0, 2500);

  const forbidden = {
    targetUnknownEnglish: landingBody.includes('target is not in the known team catalogue'),
    networkBroken: landingBody.includes('网络连接中断'),
  };
  out.facts.forbidden = forbidden;

  if (phase === 'failure') {
    const failureCopy = /平台连接已过期|平台拒绝了这个商机的导入|平台没有接受这个商机的导入|导入没有完成|这条商机正在导入中|暂时连不上招标雷达服务|这次请求没有拿到平台的回应/.test(landingBody + ' ' + (firstToast ?? ''));
    check('failure copy is Chinese and honest (F1/F2/F5 family)', failureCopy, JSON.stringify(firstToast ?? landingBody.slice(0, 200)));
    check('failure copy never says 网络连接中断', !forbidden.networkBroken);
    out.facts.failureShot = true;
  } else {
    const setupVisible = landingBody.includes('准备阶段 · 尚未开始写作');
    check('landed in bid-writing setup stage', setupVisible);
    check('no "target is not in the known team catalogue"', !forbidden.targetUnknownEnglish);
    check('no "网络连接中断"', !forbidden.networkBroken);

    const projects = projectsFor('bid-writing');
    out.facts.projectsAfterFirst = projects;
    const imported = projects.filter((p) => p.status === 'setup' && p.name);
    check('project.json written in setup state', imported.length >= 1, JSON.stringify(imported));
    const targetTenderId = imported[0]?.targetTenderId ?? null;
    out.facts.targetTenderId = targetTenderId;
    check('project prefilled with name/client/deadline', Boolean(imported[0]?.name && imported[0]?.client && imported[0]?.deadline), JSON.stringify({ name: imported[0]?.name, client: imported[0]?.client, deadline: imported[0]?.deadline }));
    check('source note records the tender id', Boolean(targetTenderId), String(targetTenderId));

    const sessions = bidWritingSessions();
    out.facts.sessionsAfterFirst = sessions;
    check('exactly one new bid-writing session', sessions.length === (sessionsBefore ?? 0) + 1, `${sessionsBefore} -> ${sessions.length}`);

    // No auto prompt: the new session's Pi transcript must carry no user turn yet.
    let userTurns = null;
    const file = sessions.at(-1)?.pi_session_file;
    if (file && existsSync(file)) {
      try { userTurns = (readFileSync(file, 'utf8').match(/"role"\s*:\s*"user"/g) ?? []).length; } catch { userTurns = null; }
    }
    out.facts.piSessionFile = file ?? null;
    out.facts.userTurns = userTurns;
    const transcriptExists = Boolean(file && existsSync(file));
    check('no prompt was sent automatically (no user turn yet)', (userTurns ?? 0) === 0, JSON.stringify({ file, userTurns, transcriptExists }));

    const dialogs = existsSync(dialogLog) ? readFileSync(dialogLog, 'utf8').trim() : '';
    out.facts.nativeDialogs = dialogs;
    check('zero native dialogs during the import', dialogs === '');

    // ── idempotency: go back and click the same tender 3 times, 300 ms apart ──
    const projectsBeforeRepeat = projectsFor('bid-writing').length;
    const sessionsBeforeRepeat = bidWritingSessions().length;
    await page.getByTestId('agent-nav-tender-radar').click({ timeout: 20000 });
    await page.waitForSelector('[data-testid=tender-radar]', { timeout: 40000 });
    await page.waitForFunction(() => document.querySelectorAll('table.tender-table tbody tr').length > 0, null, { timeout: 90000 });
    const againRows = page.locator('table.tender-table tbody tr');
    let reopened = false;
    const wantedTitle = imported[0]?.name ?? '';
    for (let i = 0; i < Math.min(await againRows.count(), 12); i += 1) {
      const rowText = await againRows.nth(i).innerText().catch(() => '');
      if (wantedTitle && !rowText.includes(wantedTitle)) continue;
      const view = againRows.nth(i).locator('button[aria-label^="查看 "]').first();
      if (!(await view.count())) continue;
      await view.click();
      await page.waitForTimeout(900);
      const detail = await bodyText();
      if (wantedTitle ? detail.includes(wantedTitle) : detail.includes('预算')) { reopened = true; break; }
    }
    say(`reopened detail: ${reopened}`);
    const repeatSlotBefore = (await page.getByTestId('bid-import-slot').innerText().catch(() => '')).trim();
    const repeatStateBefore = await page.getByTestId('bid-import-slot').getAttribute('data-state').catch(() => null);
    out.facts.repeatSlotBefore = { text: repeatSlotBefore, state: repeatStateBefore };
    say(`slot after coming back: ${JSON.stringify(out.facts.repeatSlotBefore)}`);
    await shot(page, '4-before-repeat');

    const clicks = [];
    for (let i = 0; i < 3; i += 1) {
      const current = page.getByTestId('bid-import-slot');
      const visible = await current.isVisible().catch(() => false);
      if (!visible) { clicks.push({ attempt: i + 1, clicked: false, reason: 'slot gone (surface switched)' }); await page.waitForTimeout(300); continue; }
      const text = (await current.innerText().catch(() => '')).trim();
      const state = await current.getAttribute('data-state').catch(() => null);
      const enabled = await current.isEnabled().catch(() => false);
      clicks.push({ attempt: i + 1, clicked: enabled, text, state });
      if (enabled) await current.click().catch((e) => clicks.push({ attempt: i + 1, error: String(e) }));
      await page.waitForTimeout(300);
    }
    out.facts.repeatClicks = clicks;
    say(`repeat clicks: ${JSON.stringify(clicks)}`);
    // Wait until the second attempt settles (or the shell switched away), then
    // come back to the radar so the slot's text can be read from the same place.
    for (let i = 0; i < 120; i += 1) {
      const visible = await page.getByTestId('bid-import-slot').isVisible().catch(() => false);
      const text = visible ? (await page.getByTestId('bid-import-slot').innerText().catch(() => '')).trim() : '';
      if (!visible || !text.includes('正在准备')) break;
      await page.waitForTimeout(250);
    }
    await page.waitForTimeout(3000);
    await shot(page, '5-after-repeat');
    if (!(await page.getByTestId('bid-import-slot').count())) {
      await page.getByTestId('agent-nav-tender-radar').click({ timeout: 20000 }).catch(() => undefined);
      await page.waitForSelector('[data-testid=tender-radar]', { timeout: 40000 }).catch(() => undefined);
      await page.waitForFunction(() => document.querySelectorAll('table.tender-table tbody tr').length > 0, null, { timeout: 60000 }).catch(() => undefined);
      const backRows = page.locator('table.tender-table tbody tr');
      for (let i = 0; i < Math.min(await backRows.count(), 10); i += 1) {
        const view = backRows.nth(i).locator('button[aria-label^="查看 "]').first();
        if (!(await view.count())) continue;
        await view.click();
        await page.waitForTimeout(700);
        if (await page.getByTestId('bid-import-slot').count()) break;
      }
      await shot(page, '6-back-on-radar');
    }

    const projectsAfterRepeat = projectsFor('bid-writing');
    const sessionsAfterRepeat = bidWritingSessions();
    out.facts.projectsAfterRepeat = projectsAfterRepeat;
    const sameTarget = targetTenderId ? projectsAfterRepeat.filter((p) => p.targetTenderId === targetTenderId) : projectsAfterRepeat;
    out.facts.sameTargetProjects = sameTarget;
    out.facts.sessionsAfterRepeat = { before: sessionsBeforeRepeat, after: sessionsAfterRepeat.length };
    check('same tender: exactly 1 project.json after 3 more clicks', sameTarget.length === 1, JSON.stringify(sameTarget.map((p) => p.dir)));
    check('only one new bid-writing session in total', sessionsAfterRepeat.length === sessionsBeforeRepeat, `${sessionsBeforeRepeat} -> ${sessionsAfterRepeat.length}`);
    const slotNow = (await page.getByTestId('bid-import-slot').innerText().catch(() => '')).trim();
    out.facts.slotAfterRepeat = slotNow;
    check('slot says 已导入 · 打开标书项目', slotNow.includes('已导入'), slotNow);
  }

  // ── audit: no new unknown_denied, show allowed rows ──
  const auditRows = auditSince(startedTs - 2000);
  out.facts.audit = auditRows;
  const unknown = auditRows.filter((r) => r.action === 'connector.target.unknown_denied');
  const allowed = auditRows.filter((r) => r.action === 'connector.target.allowed');
  check('no connector.target.unknown_denied in this run', unknown.length === 0, JSON.stringify(unknown));
  if (phase !== 'failure') check('connector.target.allowed exists', allowed.length > 0, JSON.stringify(allowed.slice(0, 4)));
  const dialogsFinal = existsSync(dialogLog) ? readFileSync(dialogLog, 'utf8').trim() : '';
  out.facts.nativeDialogsFinal = dialogsFinal;
  check('still zero native dialogs at the end', dialogsFinal === '');
} catch (error) {
  out.error = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  say(`ERROR ${out.error}`);
  await shot(page, '9-error').catch(() => undefined);
} finally {
  out.finishedAt = new Date().toISOString();
  try { await app.close(); } catch { /* ignore */ }
  writeFileSync(join(evidenceRoot, 'evidence.json'), JSON.stringify(out, null, 2));
  const failed = out.checks.filter((c) => !c.ok);
  say(`RESULT ${phase}: ${failed.length === 0 && !out.error ? 'PASS' : 'FAIL'} (${out.checks.length} checks, ${failed.length} failed)`);
  if (out.error) process.exitCode = 1;
  else if (failed.length) process.exitCode = 1;
}
