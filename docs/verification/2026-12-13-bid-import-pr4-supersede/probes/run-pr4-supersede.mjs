// PR-4 real-device evidence probe: 列表行的「已导入」标记 + F4 的「新建一份」（supersede）.
//
//   node docs/verification/2026-12-13-bid-import-pr4-supersede/probes/run-pr4-supersede.mjs
//
// What it proves (mock radar transport, this worktree only):
//   1. 列表只读  — 未导入的行没有任何导入控件；一次列表加载只发**一次**批量判重
//                  （`sparkii:bidImportLookupBatch`，id 数 = 整张表，不是每行一次）；
//   2. 已导入行  — 导入成功后那一行出现 `已导入标书 · 打开`；点它只 `openAgentSession`
//                  （导入命令的调用次数不变），不新建；
//   3. F4        — 已有写作中的项目时点导入 → 模态 `这个商机已有标书项目「X」（写作中）。`
//                  + [打开已有] [新建一份] [取消]；
//   4. supersede — [新建一份] 以 `force: true` 显式导入一次：盘上 2 份 project.json、
//                  新的一份 importedAt 更大、旧的那份原样还在；判重（列表行与详情页同一个
//                  IPC）指向**新**的那一份；全程 0 个原生对话框（没有第二个确认框）。
//
// `probes/pr4-control.cjs`（Electron `-r`）记录三个 IPC 的调用与参数，并在需要时让
// 详情页挂载时的判重返回 null（`hide-lookup`），这样「点击时才发现已有写作中项目」
// 这条 F4 入口是可复现的。产品代码零改动。
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const worktree = resolve('.');
const desktopDir = join(worktree, 'apps', 'desktop');
const req = createRequire(join(desktopDir, 'package.json'));
const { _electron: electron } = req('@playwright/test');

const tag = process.env.PR4_TAG ?? `pr4-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const evidenceRoot = join(worktree, '.evidence', 'bid-import-pr4-supersede', tag);
const shotDir = join(evidenceRoot, 'shots');
const publishedDir = join(worktree, 'docs/verification/2026-12-13-bid-import-pr4-supersede/shots');
mkdirSync(shotDir, { recursive: true });
mkdirSync(publishedDir, { recursive: true });

const dataDir = join(worktree, '.e2e', `data-${tag}`);
const documents = join(worktree, '.e2e', `documents-${tag}`);
const controlFile = join(evidenceRoot, 'control.json');
const callLog = join(evidenceRoot, 'calls.log');
const redirectLog = join(evidenceRoot, 'documents-redirect.log');
const dialogLog = join(evidenceRoot, 'native-dialogs.log');
for (const dir of [dataDir, documents, join(dataDir, 'external-services')]) mkdirSync(dir, { recursive: true });
writeFileSync(join(dataDir, 'external-services', 'tender-radar.json'), JSON.stringify({ mode: 'mock' }));
const control = (value) => writeFileSync(controlFile, JSON.stringify(value));
control({ mode: 'pass' });

const runLog = join(evidenceRoot, 'log.txt');
writeFileSync(runLog, '');
const out = { tag, startedAt: new Date().toISOString(), checks: [], shots: [], facts: {}, console: [] };
const say = (line) => { console.log(line); appendFileSync(runLog, `${line}\n`); };
const check = (label, ok, detail = '') => {
  out.checks.push({ label, ok: Boolean(ok), detail });
  say(`CHECK ${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` :: ${detail}` : ''}`);
  return Boolean(ok);
};
const shot = async (page, name) => {
  const file = join(shotDir, `${name}.png`);
  await page.screenshot({ path: file, fullPage: false });
  writeFileSync(join(publishedDir, `${name}.png`), readFileSync(file));
  out.shots.push(file);
  say(`[shot] ${file}`);
};
const calls = () => (existsSync(callLog)
  ? readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return { raw: line }; } })
  : []);
const batchCalls = () => calls().filter((entry) => entry.channel === 'sparkii:bidImportLookupBatch');
const importCalls = () => calls().filter((entry) => entry.channel === 'sparkii:bidImportTender');
const navCalls = () => calls().filter((entry) => entry.nav);

/** 所有 `bid-writing/*\/project.json`（只认本 worktree 的 .e2e documents）。 */
const projects = () => {
  const root = join(documents, 'Sparkii', 'workspaces', 'bid-writing');
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name, 'project.json'))
    .filter((file) => existsSync(file))
    .map((file) => ({ file, project: JSON.parse(readFileSync(file, 'utf8')) }));
};
const tenderProjects = (target) => projects().filter(({ project }) => project?.source?.targetTenderId === target);

const app = await electron.launch({
  args: ['-r', join(worktree, 'docs/verification/2026-12-13-bid-import-pr4-supersede/probes/pr4-control.cjs'), '.'],
  cwd: desktopDir,
  env: {
    ...process.env,
    SPARKII_DATA_DIR: dataDir,
    SPARKII_E2E_DOCUMENTS: documents,
    SPARKII_E2E_DOCUMENTS_LOG: redirectLog,
    SPARKII_E2E_DIALOG_LOG: dialogLog,
    SPARKII_E2E_PR4_CONTROL: controlFile,
    SPARKII_E2E_PR4_LOG: callLog,
  },
});
const page = await app.firstWindow();
page.on('console', (msg) => out.console.push(`${msg.type()}: ${msg.text()}`));
page.on('pageerror', (err) => out.console.push(`pageerror: ${err.message}`));
await page.waitForLoadState('domcontentloaded');
await page.waitForTimeout(2500);
out.facts.documents = documents;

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
  await page.waitForTimeout(1200);
};
const toList = async () => {
  if (!(await page.locator('table.tender-table tbody tr').count())) {
    await page.getByRole('button', { name: '返回列表' }).first().click().catch(() => undefined);
    await page.waitForTimeout(700);
  }
};
const openRow = async (index) => {
  await toList();
  await page.locator('table.tender-table tbody tr').nth(index).locator('button[aria-label^="查看 "]').first().click();
  await page.waitForTimeout(900);
};
const waitLanded = async (timeoutMs = 60000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const body = await page.locator('body').innerText().catch(() => '');
    if (body.includes('准备阶段') || body.includes('正在写作') || body.includes('已导出')) return Date.now() - started;
    await page.waitForTimeout(200);
  }
  return null;
};

try {
  await dismissGate();
  await backToRadar();

  // ── 1) 列表只读：未导入的行没有导入控件；一次加载只发一次批量判重 ──────────────────
  const rowsBefore = await page.locator('table.tender-table tbody tr').count();
  const marksBefore = await page.locator('[data-testid^=row-imported-]').count();
  const importButtonsBefore = await page.locator('table.tender-table tbody tr button', { hasText: '导入' }).count();
  const firstBatch = batchCalls();
  out.facts.listBefore = { rows: rowsBefore, marks: marksBefore, importButtons: importButtonsBefore, batchCalls: firstBatch };
  await shot(page, '1-list-none-imported');
  check('list: rows rendered', rowsBefore >= 2, String(rowsBefore));
  check('list: no row says 已导入 before any import', marksBefore === 0, String(marksBefore));
  check('list:未导入的行没有任何导入控件（列表只读）', importButtonsBefore === 0, String(importButtonsBefore));
  check('list: one load = one batch lookup', firstBatch.length === 1, JSON.stringify(firstBatch));
  check('list: that one call covers the whole table (not one per row)', (firstBatch[0]?.ids ?? 0) >= rowsBefore, JSON.stringify(firstBatch[0] ?? null));

  // ── 2) 导入一次 → 那一行出现「已导入标书 · 打开」 ────────────────────────────────
  await openRow(0);
  let beforeImport = await slotSnapshot();
  for (let i = 0; i < 40 && beforeImport.state !== 'idle'; i += 1) { await page.waitForTimeout(200); beforeImport = await slotSnapshot(); }
  check('detail: team tender offers 导入到标书写作', beforeImport.state === 'idle' && beforeImport.text.includes('导入到标书写作'), JSON.stringify(beforeImport));
  await slot().click();
  const landedFirst = await waitLanded();
  out.facts.landedFirst = landedFirst;
  check('first import landed in bid-writing', landedFirst !== null, String(landedFirst));
  const afterFirst = projects();
  out.facts.projectsAfterFirst = afterFirst.map(({ project }) => ({ id: project.id, name: project.name, status: project.status, source: project.source }));
  check('first import wrote exactly one project.json', afterFirst.length === 1, String(afterFirst.length));
  const target = afterFirst[0]?.project?.source?.targetTenderId;
  check('project.json carries source.targetTenderId', typeof target === 'string' && target.length > 0, String(target));

  await backToRadar();
  const markAfterFirst = page.locator('[data-testid^=row-imported-]');
  for (let i = 0; i < 40 && (await markAfterFirst.count()) !== 1; i += 1) await page.waitForTimeout(200);
  out.facts.listAfterFirst = {
    marks: await markAfterFirst.count(),
    markText: ((await markAfterFirst.first().innerText().catch(() => '')) || '').trim(),
    testId: await markAfterFirst.first().getAttribute('data-testid').catch(() => null),
  };
  await shot(page, '2-list-imported');
  check('list: the imported tender row says 已导入标书 · 打开', out.facts.listAfterFirst.marks === 1 && out.facts.listAfterFirst.markText.includes('已导入标书 · 打开'), JSON.stringify(out.facts.listAfterFirst));
  check('list: no other row got a mark', (await markAfterFirst.count()) === 1, String(await markAfterFirst.count()));

  // 点行尾标记：只打开那一份（导入命令次数不变）。
  const importCallsBeforeMarkClick = importCalls().length;
  await markAfterFirst.first().click();
  const landedFromMark = await waitLanded();
  out.facts.landedFromMark = landedFromMark;
  check('row mark opens the project (navigation only)', landedFromMark !== null, String(landedFromMark));
  check('row mark never calls bidImportTender', importCalls().length === importCallsBeforeMarkClick, JSON.stringify(importCalls()));

  // ── 3) F4：已有写作中的项目 → 模态三选一 ──────────────────────────────────────────
  // 把那一份改成「写作中」（真机写法：项目已经在写），并让详情页挂载时的判重看不到它，
  // 这样点击时的那次 recheck 才走到 F4（与真机“另一个窗口刚建好”的时序等价）。
  const seeded = tenderProjects(target);
  const oldFile = seeded[0]?.file;
  if (!oldFile.startsWith(documents)) throw new Error(`refusing to write outside the probe documents dir: ${oldFile}`);
  const oldProject = JSON.parse(readFileSync(oldFile, 'utf8'));
  writeFileSync(oldFile, JSON.stringify({ ...oldProject, status: 'drafting' }, null, 2));
  say(`set ${oldFile} status=drafting`);
  control({ mode: 'hide-lookup' });
  await backToRadar();
  await openRow(0);
  let hidden = await slotSnapshot();
  for (let i = 0; i < 40 && hidden.state !== 'idle'; i += 1) { await page.waitForTimeout(200); hidden = await slotSnapshot(); }
  out.facts.hiddenProbe = hidden;
  check('F4 setup: probe hidden → cell is still 导入到标书写作', hidden.state === 'idle', JSON.stringify(hidden));
  control({ mode: 'pass' });
  await slot().click();
  const modal = page.getByTestId('bid-import-conflict');
  await modal.waitFor({ timeout: 15000 }).catch(() => undefined);
  await page.waitForTimeout(500);
  out.facts.conflict = {
    present: await modal.count(),
    text: ((await modal.innerText().catch(() => '')) || '').trim(),
    newEnabled: await page.getByTestId('bid-import-conflict-new').isEnabled().catch(() => false),
  };
  await shot(page, '3-f4-modal');
  check('F4: modal appears with the designer copy', out.facts.conflict.present === 1 && out.facts.conflict.text.includes('这个商机已有标书项目「') && out.facts.conflict.text.includes('（写作中）。'), out.facts.conflict.text.slice(0, 200));
  check('F4: three buttons are offered', (await page.getByTestId('bid-import-conflict-open').count()) === 1 && (await page.getByTestId('bid-import-conflict-new').count()) === 1 && (await page.getByRole('button', { name: '取消' }).count()) >= 1);
  check('F4: [新建一份] is enabled', out.facts.conflict.newEnabled === true);

  // ── 4) [新建一份]：显式 force 导入一次，旧的那份不删 ─────────────────────────────
  const importCallsBeforeNewCopy = importCalls().length;
  await page.getByTestId('bid-import-conflict-new').click();
  // 导入成功 → 主进程在提交点之后发一次 `agent-context-opened` → 壳层切到新项目。
  const landedNewCopy = await waitLanded();
  out.facts.landedNewCopy = landedNewCopy;
  await page.waitForTimeout(1200);
  out.facts.importCalls = importCalls();
  const forced = importCalls().slice(importCallsBeforeNewCopy);
  await shot(page, '4-after-new-copy');
  check('F4: [新建一份] calls the import command exactly once', forced.length === 1, JSON.stringify(forced));
  check('F4: that call is explicit (force: true), not a reuse', forced[0]?.force === true && forced[0]?.reused === false, JSON.stringify(forced[0] ?? null));
  check('F4: no second confirmation dialog', readFileSync(dialogLog, 'utf8').trim() === '', readFileSync(dialogLog, 'utf8').slice(0, 200));
  check('F4: the new copy really opened (one navigation after the commit)', landedNewCopy !== null, String(landedNewCopy));
  const copies = tenderProjects(target);
  out.facts.copies = copies.map(({ file, project }) => ({ file, id: project.id, name: project.name, status: project.status, importedAt: project.source?.importedAt }));
  check('supersede: two projects now share the tender', copies.length === 2, String(copies.length));
  const sorted = [...copies].sort((a, b) => (a.project.source?.importedAt ?? 0) - (b.project.source?.importedAt ?? 0));
  check('supersede: the new copy has the larger importedAt', (sorted[1]?.project?.source?.importedAt ?? 0) > (sorted[0]?.project?.source?.importedAt ?? 0), JSON.stringify(out.facts.copies));
  check('supersede: the old copy is untouched (drafting, same id)', sorted[0]?.project?.id === oldProject.id && sorted[0]?.project?.status === 'drafting', JSON.stringify(sorted[0]?.project ?? null));

  // ── 5) 列表行与详情页都指向新的一份；点行尾标记只导航 ───────────────────────────
  await backToRadar();
  // 详情页再打开同一条：与列表同一个 IPC，应该已经是新那一份的「已导入」。
  await openRow(0);
  let reopened = await slotSnapshot();
  for (let i = 0; i < 60 && reopened.state !== 'imported'; i += 1) { await page.waitForTimeout(200); reopened = await slotSnapshot(); }
  out.facts.reopenedDetail = reopened;
  check('detail: the slot points at the newest copy (imported, not 导入到标书写作)', reopened.state === 'imported' && reopened.text.includes('已导入'), JSON.stringify(reopened));
  await toList();
  const mark = page.locator('[data-testid^=row-imported-]');
  for (let i = 0; i < 50 && (await mark.count()) !== 1; i += 1) await page.waitForTimeout(200);
  out.facts.listAfterNewCopy = { marks: await mark.count(), testId: await mark.first().getAttribute('data-testid').catch(() => null) };
  await shot(page, '5-list-new-copy');
  check('list: still exactly one mark for the tender (the new copy)', out.facts.listAfterNewCopy.marks === 1, JSON.stringify(out.facts.listAfterNewCopy));
  const lookupNow = await page.evaluate((tender) => window.sparkii.bidImportLookup('bid-writing', tender), target);
  out.facts.lookupAfterNewCopy = lookupNow;
  check('supersede: the lookup points at the newest copy', Boolean(lookupNow?.sessionId) && lookupNow?.status === 'setup', JSON.stringify(lookupNow));
  const navsBefore = navCalls().length;
  const importBeforeNav = importCalls().length;
  await mark.first().click();
  const landedAfterNewCopy = await waitLanded();
  await page.waitForTimeout(800);
  out.facts.navAfterMarkClick = navCalls().slice(navsBefore);
  check('list mark (new copy) opens a project', landedAfterNewCopy !== null, String(landedAfterNewCopy));
  check('list mark opens the NEW session', out.facts.navAfterMarkClick.some((entry) => entry.nav?.sessionId && entry.nav.sessionId === lookupNow?.sessionId), JSON.stringify({ expected: lookupNow?.sessionId, got: out.facts.navAfterMarkClick }));
  check('list mark still calls no import command', importCalls().length === importBeforeNav, String(importBeforeNav));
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
