// PR-3 real-device evidence probe: the four frames of the import cell.
//
//   node docs/verification/2026-12-13-bid-import-pr3-states/probes/run-pr3-states.mjs
//
// What it proves (mock radar transport, mock ticket, this worktree only):
//   1. 进行中  — clicking the cell never leaves an empty frame (`正在建项目…`);
//   2. > 8s    — the slot switches to `正在解析附件，可能要几十秒…` + `[去标书写作]`,
//                and that button is navigation, not a second import;
//   3. F5      — a gate denial lands in an inline decision card (渠道 1), with
//                `[看原因]` and **no** `[重新连接]` / no 「已导入」;
//   4. 已导入  — after the project really exists, coming back to the radar shows
//                `已导入 · 打开标书项目`; one import emits exactly one
//                `agent-context-opened`.
//
// Timing control lives in `pr3-state-control.cjs` (main-process `-r` hook): it can
// delay or deny `sparkii:openAgentWithContext` per call. Product code is untouched.
//
// Order note: the mock radar catalogue has exactly one team tender (the rest are
// local/private, which have no import cell at all), so F5 runs first on it — a
// denial creates nothing — then the page is reloaded to reset the cell to idle and
// the delayed success runs on the same tender.
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const worktree = resolve('.');
const desktopDir = join(worktree, 'apps', 'desktop');
const req = createRequire(join(desktopDir, 'package.json'));
const { _electron: electron } = req('@playwright/test');

const evidenceRoot = join(worktree, '.evidence', 'bid-import-pr3-states');
const shotDir = join(evidenceRoot, 'shots');
const documentDir = join(evidenceRoot, 'published');
mkdirSync(shotDir, { recursive: true });
mkdirSync(documentDir, { recursive: true });

const dataDir = join(worktree, '.e2e', 'data-pr3-states');
const documents = join(worktree, '.e2e', 'documents-pr3-states');
const controlFile = join(evidenceRoot, 'control.json');
const callLog = join(evidenceRoot, 'import-calls.log');
const redirectLog = join(evidenceRoot, 'documents-redirect.log');
const dialogLog = join(evidenceRoot, 'native-dialogs.log');
for (const dir of [dataDir, documents, join(dataDir, 'external-services')]) mkdirSync(dir, { recursive: true });
// Mock transport: demo tenders, no live platform calls.
writeFileSync(join(dataDir, 'external-services', 'tender-radar.json'), JSON.stringify({ mode: 'mock' }));
const control = (value) => writeFileSync(controlFile, JSON.stringify(value));
control({ mode: 'pass' });

const runLog = join(evidenceRoot, 'log.txt');
writeFileSync(runLog, '');
const out = { startedAt: new Date().toISOString(), steps: [], checks: [], shots: [], facts: {}, console: [] };
const say = (line) => { console.log(line); out.steps.push(line); appendFileSync(runLog, `${line}\n`); };
const check = (label, ok, detail = '') => {
  out.checks.push({ label, ok: Boolean(ok), detail });
  say(`CHECK ${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` :: ${detail}` : ''}`);
  return Boolean(ok);
};
const shot = async (page, name) => {
  const file = join(shotDir, `${name}.png`);
  const published = join(documentDir, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  writeFileSync(published, readFileSync(file));
  out.shots.push(file);
  say(`[shot] ${file}`);
  return file;
};

const app = await electron.launch({
  args: ['-r', join(worktree, 'docs/verification/2026-12-13-bid-import-pr3-states/probes/pr3-state-control.cjs'), '.'],
  cwd: desktopDir,
  env: {
    ...process.env,
    SPARKII_DATA_DIR: dataDir,
    SPARKII_E2E_DOCUMENTS: documents,
    SPARKII_E2E_DOCUMENTS_LOG: redirectLog,
    SPARKII_E2E_DIALOG_LOG: dialogLog,
    SPARKII_E2E_PR3_CONTROL: controlFile,
    SPARKII_E2E_PR3_LOG: callLog,
  },
});
const page = await app.firstWindow();
page.on('console', (msg) => out.console.push(`${msg.type()}: ${msg.text()}`));
page.on('pageerror', (err) => out.console.push(`pageerror: ${err.message}`));
await page.waitForLoadState('domcontentloaded');
await page.waitForTimeout(2500);

const slot = () => page.getByTestId('bid-import-slot');
const slotSnapshot = async () => {
  const el = slot();
  if (!(await el.count())) return { present: false, text: '', state: null };
  return {
    present: true,
    text: ((await el.innerText().catch(() => '')) || '').trim(),
    state: await el.getAttribute('data-state').catch(() => null),
  };
};
const dismissGate = async () => {
  const gate = page.locator('[data-testid=platform-gate]');
  if (await gate.count()) {
    await page.getByRole('button', { name: '先不登录，只用本地 Agent' }).click();
    await page.waitForTimeout(2500);
    say('dismissed the first-start platform gate (local-only)');
  }
};
const backToRadar = async () => {
  if (await slot().count()) return;
  await page.getByTestId('agent-nav-tender-radar').click({ timeout: 20000 });
  await page.waitForSelector('[data-testid=tender-radar]', { timeout: 40000 });
  await page.waitForFunction(() => document.querySelectorAll('table.tender-table tbody tr').length > 0, null, { timeout: 90000 });
};
const openRow = async (index) => {
  // The detail view replaces the table; coming back to the list is part of the accessor.
  if (!(await page.locator('table.tender-table tbody tr').count())) {
    await page.getByRole('button', { name: '返回列表' }).first().click().catch(() => undefined);
    await page.waitForTimeout(500);
  }
  const rows = page.locator('table.tender-table tbody tr');
  const view = rows.nth(index).locator('button[aria-label^="查看 "]').first();
  await view.click();
  await page.waitForTimeout(900);
};
/** 第一个「团队商机 + 导入格可用」的行号（本地商机没有这一格）。 */
const findIdleRow = async () => {
  const rows = page.locator('table.tender-table tbody tr');
  for (let i = 0; i < Math.min(await rows.count(), 12); i += 1) {
    await openRow(i);
    const snapshot = await slotSnapshot();
    if (snapshot.present && snapshot.state === 'idle' && (await slot().isEnabled().catch(() => false))) return i;
  }
  return -1;
};

try {
  await dismissGate();
  out.facts.platformStatus = await page.evaluate(() => window.sparkii.platformStatus()).catch((e) => ({ error: String(e) }));
  await backToRadar();
  const row = await findIdleRow();
  say(`idle import row: ${row}`);
  if (row < 0) throw new Error('no team tender exposes a usable import cell');

  // ── 3) F5: a gate denial lands in an inline decision card (not a toast, no reconnect) ──
  control({ mode: 'deny', delayMs: 400, code: 'TARGET_DENIED', requestId: 'req-pr3-evidence' });
  const beforeClick = await slotSnapshot();
  out.facts.beforeClick = beforeClick;
  check('idle cell says 导入到标书写作', beforeClick.state === 'idle' && beforeClick.text.includes('导入到标书写作'), JSON.stringify(beforeClick));
  await slot().click();
  const card = page.getByTestId('bid-import-card');
  await card.waitFor({ timeout: 10000 }).catch(() => undefined);
  await page.waitForTimeout(600);
  const failure = { ...(await slotSnapshot()), card: ((await card.innerText().catch(() => '')) || '').trim() };
  out.facts.f5 = failure;
  await shot(page, '3-f5');
  check('F5: inline decision card (渠道 1)', failure.state === 'failed-F5' && Boolean(failure.card), JSON.stringify(failure));
  check('F5: copy comes from the code table', failure.card.includes('平台拒绝了这个商机的导入：不在你的团队可见范围内。') && failure.card.includes('导入被拒绝，项目没有建成。'), failure.card);
  check('F5: no [重新连接]', (await page.getByTestId('bid-import-reconnect').count()) === 0);
  check('F5: no "已导入" in the cell', !failure.text.includes('已导入'), failure.text);
  check('F5: no 网络连接中断', !failure.card.includes('网络连接中断') && !failure.text.includes('网络连接中断'), failure.card);
  check('F5: [看原因] is offered', (await page.getByTestId('bid-import-reason').count()) === 1);
  await page.getByTestId('bid-import-reason').click();
  await page.waitForTimeout(500);
  out.facts.reasonDialog = ((await page.getByTestId('bid-import-reason-dialog').innerText().catch(() => '')) || '').trim();
  check('F5: dialog shows raw code + request id', out.facts.reasonDialog.includes('TARGET_DENIED') && out.facts.reasonDialog.includes('req-pr3-evidence'), out.facts.reasonDialog.slice(0, 240));
  await shot(page, '5-f5-reason');
  await page.keyboard.press('Escape').catch(() => undefined);
  await page.waitForTimeout(300);

  // ── reset: reload so the cell is idle again (a denial created nothing on disk) ──
  await page.reload();
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(2600);
  await dismissGate();
  await backToRadar();
  const rowAfterReload = await findIdleRow();
  say(`idle row after reload: ${rowAfterReload}`);
  if (rowAfterReload !== row) throw new Error(`team tender row moved after reload: ${row} -> ${rowAfterReload}`);

  // ── 1) 进行中 → 2) > 8s: hold the real handler for 9.5s, then let it run ──
  control({ mode: 'delay', delayMs: 9500 });
  await slot().click();
  const clickAt = Date.now();
  await page.waitForTimeout(450);
  const working = await slotSnapshot();
  out.facts.working = { ...working, atMs: Date.now() - clickAt };
  await shot(page, '1-working');
  check('进行中: slot text is non-empty (no blank frame)', Boolean(working.text) && working.state === 'working', JSON.stringify(out.facts.working));
  check('进行中: first frame is 正在建项目…', working.text.includes('正在建项目…'), working.text);

  let parsingAt = null;
  for (let i = 0; i < 200; i += 1) {
    if (await page.getByTestId('bid-import-go').count()) { parsingAt = Date.now() - clickAt; break; }
    await page.waitForTimeout(100);
  }
  const parsing = await slotSnapshot();
  out.facts.parsing = { ...parsing, atMs: parsingAt };
  await shot(page, '2-parsing');
  check('> 8s: slot switches to the parsing sentence', parsingAt !== null && parsing.text.includes('正在解析附件，可能要几十秒…'), JSON.stringify(out.facts.parsing));
  check('> 8s: the wait is >= 8000ms', parsingAt !== null && parsingAt >= 8000, String(parsingAt));
  check('> 8s: [去标书写作] is offered', (await page.getByTestId('bid-import-go').count()) === 1);

  // Landing happens when the real handler returns (one session, one navigation event).
  let landedMs = null;
  for (let i = 0; i < 200; i += 1) {
    const body = await page.locator('body').innerText().catch(() => '');
    if (body.includes('准备阶段 · 尚未开始写作')) { landedMs = Date.now() - clickAt; break; }
    await page.waitForTimeout(150);
  }
  out.facts.landedMs = landedMs;
  check('import landed in bid-writing setup stage', landedMs !== null, String(landedMs));
  if (landedMs !== null) {
    out.facts.setupBody = (await page.locator('body').innerText().catch(() => '')).slice(0, 1200);
    await shot(page, '6-after-landing');
  }

  // ── 4) 已导入: coming back to the same tender reads the disk, not a cached Map ──
  control({ mode: 'pass' });
  await backToRadar();
  await openRow(row);
  let imported = await slotSnapshot();
  for (let i = 0; i < 60 && imported.state !== 'imported'; i += 1) {
    await page.waitForTimeout(200);
    imported = await slotSnapshot();
  }
  out.facts.imported = imported;
  await shot(page, '4-imported');
  check('已导入: slot says 已导入 · 打开标书项目', imported.state === 'imported' && imported.text.includes('已导入'), JSON.stringify(imported));
  check('已导入: no toast in the radar surface', (await page.locator('[data-testid=bid-import-toast]').count()) === 0);

  // ── counts: two import attempts, exactly one navigation event ──
  const logLines = readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return { raw: line }; } });
  out.facts.calls = logLines;
  const navs = logLines.filter((line) => line.nav);
  const dialogCalls = existsSync(dialogLog) ? readFileSync(dialogLog, 'utf8').trim() : '';
  out.facts.nativeDialogs = dialogCalls;
  check('two import attempts in this run (one denial, one delayed success)', logLines.filter((line) => line.mode === 'delay' || line.mode === 'deny').length === 2, JSON.stringify(logLines));
  check('one import → exactly one agent-context-opened', navs.length === 1, JSON.stringify(navs));
  check('zero native dialogs (no confirmation box introduced)', dialogCalls === '', dialogCalls);
} catch (error) {
  out.error = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  say(`ERROR ${out.error}`);
  await shot(page, '9-error').catch(() => undefined);
} finally {
  out.finishedAt = new Date().toISOString();
  try { await app.close(); } catch { /* ignore */ }
  writeFileSync(join(evidenceRoot, 'evidence.json'), JSON.stringify(out, null, 2));
  const failed = out.checks.filter((entry) => !entry.ok);
  say(`RESULT: ${!out.error && failed.length === 0 ? 'PASS' : 'FAIL'} (${out.checks.length} checks, ${failed.length} failed)`);
  if (out.error || failed.length) process.exitCode = 1;
}
