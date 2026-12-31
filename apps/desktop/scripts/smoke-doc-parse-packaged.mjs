/*
 * item 381 track A: real packaged app IPC smoke.
 *
 * Launches the packaged executable with isolated SPARKII_DATA_DIR and
 * --user-data-dir, creates a contract-review session whose workspace contains
 * the real docx/xlsx fixtures (authorization via session workspacePath, NOT
 * SPARKII_E2E_* which is disabled when app.isPackaged), then exercises the
 * real IPC paths:
 *   - parseDocumentPreview(docx, sessionId, true) -> structure blocks/tables
 *   - parseDocumentPreview(docx, sessionId, false) -> text
 *   - parseDocumentPreview(xlsx, sessionId, ...) -> GFM tables / Chinese cells
 *   - contractPreflight -> contractType/businessLines/myRole
 *   - historical review without structure.json -> contractExport(clean) rebuilds
 *     and persists a non-empty structure.json before writing the docx
 *
 * Any failure (or legacy default-only error text) exits non-zero.
 */
import { _electron as electron } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixturesRoot = join(desktopRoot, 'test', 'fixtures');
const FORBIDDEN = [
  /Cannot read properties of undefined/i,
  /XLSX\.read is not a function/i,
  /imgElement/i,
  /DOCUMENT_PARSE_FAILED/i,
];

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--exe') opts.exe = argv[++i];
    else if (argv[i] === '--app-out') opts.appOut = argv[++i];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return opts;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertNoForbidden(label, value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  for (const pattern of FORBIDDEN) {
    assert(!pattern.test(text), `${label} contains forbidden legacy parse error (${pattern}): ${text.slice(0, 1000)}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const appOutDir = opts.appOut
    ? (/^[A-Za-z]:/.test(opts.appOut) ? opts.appOut : join(desktopRoot, opts.appOut))
    : join(desktopRoot, 'out', 'win-unpacked');
  let exe = opts.exe;
  if (exe) {
    exe = /^[A-Za-z]:/.test(exe) || exe.startsWith('/') ? exe : join(desktopRoot, exe);
  } else {
    exe = [join(appOutDir, 'Sparkii.exe'), join(appOutDir, 'sparkii-desktop.exe')].find((candidate) => existsSync(candidate));
  }
  assert(exe && existsSync(exe), `packaged executable not found: ${exe ?? '(default)'}`);

  const root = mkdtempSync(join(tmpdir(), 'sparkii-doc-parse-packaged-'));
  const dataDir = join(root, 'data');
  const userDataDir = join(root, 'user-data');
  // Contract-review workspace admission rejects dirs inside closure roots
  // (home, AppData/Local temp, dataDir). Use a unique workspaces subdir under
  // Documents and remove only this smoke-owned directory afterwards.
  const workspaceParent = join(homedir(), 'Documents', 'Sparkii', 'workspaces', 'contract-review');
  const workspace = join(workspaceParent, `doc-parse-smoke-${randomUUID().slice(0, 8)}`);
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fixtures = {
    nativeDocx: join(workspace, 'native.docx'),
    tableDocx: join(workspace, '01-table-merged.docx'),
    goldenDocx: join(workspace, 'contract.docx'),
    xlsx: join(workspace, 'sample.xlsx'),
  };
  copyFileSync(join(fixturesRoot, 'native.docx'), fixtures.nativeDocx);
  copyFileSync(join(fixturesRoot, 'contract-review', 'spike', 'docx', '01-table-merged.docx'), fixtures.tableDocx);
  copyFileSync(join(fixturesRoot, 'contract-review', 'golden', 'golden-procurement-01', 'contract.docx'), fixtures.goldenDocx);
  copyFileSync(join(fixturesRoot, 'doc-parse-381', 'sample.xlsx'), fixtures.xlsx);

  console.log(`[smoke-doc-parse-packaged] launching ${exe}`);
  console.log(`[smoke-doc-parse-packaged] isolated dataDir=${dataDir} userDataDir=${userDataDir}`);
  let app;
  try {
    app = await electron.launch({
      executablePath: exe,
      args: [`--user-data-dir=${userDataDir}`, '--disable-gpu'],
      env: {
        ...process.env,
        SPARKII_DATA_DIR: dataDir,
        SPARKII_USER_DATA_DIR: userDataDir,
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      },
      timeout: 120_000,
    });
    const child = app.process();
    child.stdout?.on('data', (chunk) => process.stdout.write(`[app:stdout] ${String(chunk)}`));
    child.stderr?.on('data', (chunk) => process.stderr.write(`[app:stderr] ${String(chunk)}`));
    // Packaged startup opens a splash window first; wait for the real app window
    // whose preload exposes window.sparkii (the splash may close and detach).
    let page = null;
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline && !page) {
      for (const candidate of app.windows()) {
        try {
          const ready = await Promise.race([
            candidate.evaluate(() => Boolean(window.sparkii)),
            sleep(2_000).then(() => false),
          ]);
          if (ready) { page = candidate; break; }
        } catch { /* splash window closed or not ready */ }
      }
      if (!page) await sleep(250);
    }
    assert(page, 'packaged app never exposed window.sparkii on any window');
    page.on('crash', () => console.error('[smoke-doc-parse-packaged] page crashed'));
    page.on('console', (msg) => console.log(`[renderer:${msg.type()}] ${msg.text()}`));
    console.log('[smoke-doc-parse-packaged] packaged window + preload ready');

    const created = await page.evaluate(async (workspacePath) => window.sparkii.createSession({
      profileId: 'contract-review',
      workspacePath,
      workspaceKind: 'user',
    }), workspace);
    assert(created && created.ok === true && typeof created.sessionId === 'string',
      `createSession failed: ${JSON.stringify(created)}`);
    const sessionId = created.sessionId;
    console.log(`[smoke-doc-parse-packaged] created contract-review session ${sessionId} (workspacePath=${created.workspacePath})`);

    // 1) docx preview with structure (table fixture) + without structure (native fixture)
    const docxPreview = await page.evaluate(async ({ path, sessionId: sid }) =>
      window.sparkii.parseDocumentPreview(path, sid, true),
    { path: fixtures.tableDocx, sessionId });
    assertNoForbidden('docx preview(structure)', docxPreview);
    assert(docxPreview?.ok === true, `docx preview(structure) failed: ${JSON.stringify(docxPreview)}`);
    assert(typeof docxPreview.text === 'string' && docxPreview.text.length > 0, 'docx preview text empty');
    assert((docxPreview.structure?.blocks?.length ?? 0) > 0, 'docx preview structure.blocks empty');
    assert((docxPreview.structure?.tables?.length ?? 0) > 0, 'table docx fixture produced no structure.tables');
    console.log(`[smoke-doc-parse-packaged] docx preview(structure) OK: blocks=${docxPreview.structure.blocks.length} tables=${docxPreview.structure.tables.length}`);

    const docxPlain = await page.evaluate(async ({ path, sessionId: sid }) =>
      window.sparkii.parseDocumentPreview(path, sid, false),
    { path: fixtures.nativeDocx, sessionId });
    assertNoForbidden('docx preview(plain)', docxPlain);
    assert(docxPlain?.ok === true && typeof docxPlain.text === 'string' && docxPlain.text.trim().length > 0,
      `docx preview(plain) failed: ${JSON.stringify(docxPlain)}`);
    console.log(`[smoke-doc-parse-packaged] docx preview(plain) OK: textLength=${docxPlain.text.trim().length}`);

    // 2) xlsx table import/parse
    const xlsxPreview = await page.evaluate(async ({ path, sessionId: sid }) =>
      window.sparkii.parseDocumentPreview(path, sid, true),
    { path: fixtures.xlsx, sessionId });
    assertNoForbidden('xlsx preview', xlsxPreview);
    assert(xlsxPreview?.ok === true, `xlsx preview failed: ${JSON.stringify(xlsxPreview)}`);
    const xlsxText = String(xlsxPreview.text ?? '');
    assert(xlsxText.includes('报价表') && xlsxText.includes('应用服务器') && xlsxText.includes('| --- |'),
      `xlsx preview text missing Chinese headers/table: ${xlsxText.slice(0, 300)}`);
    console.log(`[smoke-doc-parse-packaged] xlsx preview/table import OK: textLength=${xlsxText.length}`);

    // 3) contract preflight through real IPC
    const preflight = await page.evaluate(async ({ sessionId: sid, path }) =>
      window.sparkii.contractPreflight({ sessionId: sid, documentPath: path, source: 'chooser' }),
    { sessionId, path: fixtures.tableDocx });
    assertNoForbidden('contract preflight', preflight);
    assert(preflight && preflight.ok !== false && !preflight.error,
      `contract preflight failed: ${JSON.stringify(preflight)}`);
    assert(typeof preflight.contractType === 'string' && Array.isArray(preflight.businessLines)
      && typeof preflight.myRole === 'string', `contract preflight shape invalid: ${JSON.stringify(preflight)}`);
    console.log(`[smoke-doc-parse-packaged] contractPreflight OK: type=${preflight.contractType} role=${preflight.myRole}`);

    // 4) historical review (missing structure.json) rebuilt via contractExport clean path.
    let configState = null;
    try {
      configState = await page.evaluate(() => window.sparkii.contractConfigState());
    } catch { /* fall back to local user key */ }
    const localUserKey = createHash('sha256').update('\nunknown', 'utf8').digest('hex').slice(0, 16);
    const userKey = configState && /^[0-9a-f]{16}$/.test(String(configState.userKey))
      ? String(configState.userKey)
      : localUserKey;
    const reviewId = 'rv_11111111-1111-4111-8111-111111111111';
    const reviewDir = join(dataDir, 'contract-review', 'users', userKey, 'reviews', reviewId);
    mkdirSync(reviewDir, { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(join(reviewDir, 'meta.json'), JSON.stringify({
      schemaVersion: 1,
      reviewId,
      userKey,
      sessionId,
      createdAt: nowIso,
      updatedAt: nowIso,
      status: 'completed',
      document: { fileName: basename(fixtures.tableDocx), path: fixtures.tableDocx, kind: 'docx', parserVersion: 'doc-struct-v1' },
    }), 'utf8');
    const minimalResult = {
      schemaVersion: 2,
      reviewId,
      sessionId,
      seedVersion: 'smoke-seed',
      configVersion: null,
      configSource: 'builtin',
      configPublishedAt: nowIso,
      configPublishedBy: { id: 'smoke', displayName: 'smoke' },
      lawLibraryVersion: 'smoke',
      generatedAt: nowIso,
      status: 'completed',
      input: {
        contractType: 'other',
        contractTypeSource: 'fallback',
        contractTypeConfidence: 0,
        myRole: 'party_b',
        myRoleLabel: '乙方',
        businessLines: [],
        template: null,
        checklistLabel: '通用内置清单',
      },
      document: { fileName: basename(fixtures.tableDocx), kind: 'docx', parserVersion: 'doc-struct-v1' },
      summary: { total: 0, mustFix: 0, negotiate: 0, lowConfirm: 0, needsLegal: 0, byCategory: {} },
      elements: { parties: [], paymentNodes: [], attachments: [] },
      templateCheck: {
        template: null,
        templateAccess: 'missing',
        comparisonEnabled: false,
        status: 'skipped',
        lockedClauseCount: 0,
        fillableFieldCount: 0,
        locked: { total: 0, passed: 0, changed: 0, missing: 0 },
        fillable: { total: 0, filled: 0, missing: 0 },
      },
      items: [],
      knowledgeStatus: {
        configured: false, available: false, datasetIds: [], datasets: [], missingDatasetCount: 0,
        datasetIdsEmptySemantics: 'none', topK: 8, similarityThreshold: 0.55, retrievedChunks: 0,
      },
      lawLibraryStatus: {
        versionAligned: true, snapshotValid: true, configVersion: 'smoke',
        configChecksum: '0'.repeat(64), snapshotId: 'smoke', snapshotVersion: 'smoke',
        snapshotChecksum: '0'.repeat(64), snapshotSource: 'bundled',
      },
      diagnostics: {
        droppedUnverified: 0, fuzzyAnchored: 0, gradeOverridden: 0, failedGroups: 0,
        droppedCitations: 0, skippedRules: 0, skippedCheckers: 0,
        unknownSeedRuleIds: [], templateChecksSkipped: false, unboundFillableUnresolved: 0,
      },
    };
    writeFileSync(join(reviewDir, 'result.json'), JSON.stringify(minimalResult), 'utf8');
    writeFileSync(join(reviewDir, 'decisions.json'), JSON.stringify({
      schemaVersion: 1, reviewId, decisions: {}, updatedAt: nowIso, digest: 'd'.repeat(64),
    }), 'utf8');
    assert(!existsSync(join(reviewDir, 'structure.json')), 'historical fixture must start without structure.json');

    try {
      await page.evaluate((sid) => window.sparkii.openChatSession(sid), sessionId);
    } catch { /* createSession usually keeps the runtime binding; export will surface errors */ }

    const exportRequest = { sessionId, reviewId, kind: 'clean', fileName: 'smoke-clean.docx' };
    let exportSettled = false;
    let exportResult = null;
    let exportThrown = null;
    const exportPromise = page.evaluate((req) => window.sparkii.contractExport(req), exportRequest)
      .then((res) => { exportResult = res; })
      .catch((err) => { exportThrown = err; })
      .finally(() => { exportSettled = true; });
    for (let i = 0; i < 240 && !exportSettled; i += 1) {
      let pending = [];
      try {
        pending = await page.evaluate(() => window.sparkii.listPendingApprovals());
      } catch { /* window may still be busy */ }
      const target = Array.isArray(pending)
        ? pending.find((proposal) => proposal && proposal.sessionId === sessionId && proposal.toolName === 'report.export')
        : null;
      if (target && typeof target.id === 'string') {
        await page.evaluate(({ id }) => window.sparkii.decideApproval(id, true), { id: target.id });
        console.log(`[smoke-doc-parse-packaged] approved report.export proposal ${target.id}`);
        break;
      }
      await sleep(250);
    }
    await Promise.race([exportPromise, sleep(60_000).then(() => { throw new Error('historical rebuild export timeout'); })]);
    assert(exportThrown === null, `contractExport threw: ${exportThrown instanceof Error ? exportThrown.message : String(exportThrown)}`);
    assertNoForbidden('historical contractExport', exportResult);
    assert(exportResult && exportResult.ok === true, `historical rebuild/export failed: ${JSON.stringify(exportResult)}`);
    const structurePath = join(reviewDir, 'structure.json');
    assert(existsSync(structurePath), 'historical rebuild did not persist structure.json');
    const rebuiltStructure = JSON.parse(readFileSync(structurePath, 'utf8'));
    assert(Array.isArray(rebuiltStructure.blocks) && rebuiltStructure.blocks.length > 0,
      'rebuilt structure.json has no blocks');
    assert(typeof exportResult.targetPath === 'string' && existsSync(exportResult.targetPath),
      `export target missing: ${JSON.stringify(exportResult.targetPath)}`);
    console.log(`[smoke-doc-parse-packaged] historical structure rebuild + export OK: blocks=${rebuiltStructure.blocks.length} target=${exportResult.targetPath}`);

    // 5) error center must not contain legacy parse failures from this smoke run.
    try {
      const errorPage = await page.evaluate(() => window.sparkii.listErrorsPage({ limit: 100 }));
      const rows = Array.isArray(errorPage?.rows) ? errorPage.rows : [];
      const badRows = rows.filter((row) => row && FORBIDDEN.some((pattern) => pattern.test(String(row.message ?? ''))));
      assert(badRows.length === 0, `errors contain legacy document parse errors: ${JSON.stringify(badRows.slice(0, 3))}`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('errors contain')) throw error;
      /* non-critical if error center API shape differs */
    }

    console.log('SMOKE_DOC_PARSE_PACKAGED_IPC_OK');
  } finally {
    if (app) await app.close().catch(() => undefined);
    if (process.env.SPARKII_SMOKE_KEEP === '1') {
      console.error(`[smoke-doc-parse-packaged] KEEP root=${root} workspace=${workspace}`);
    } else {
      rmSync(root, { recursive: true, force: true });
      if (existsSync(workspace)) rmSync(workspace, { recursive: true, force: true });
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(`[smoke-doc-parse-packaged] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exit(1);
}
