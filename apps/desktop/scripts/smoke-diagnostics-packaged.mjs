/*
 * W5/B2 packaged/asar diagnostics worker gate.
 *
 * Verifies the real electron-builder output:
 *   1. app.asar contains dist-electron/main/diagnostics-worker.js and index.js;
 *      does NOT contain dist-electron/meta.json, document-parse-probe, or yauzl;
 *   2. app.asar.unpacked contains better-sqlite3 native prebuild;
 *   3. launches packaged app with isolated SPARKII_DATA_DIR/--user-data-dir,
 *      overrides the main-process save dialog only in this isolated test process,
 *      runs real IPC diagnosticsPreview + diagnosticsExport (worker_threads in asar),
 *      then verifies the produced zip with scripts/diagnostics/verify-bundle.mjs.
 *
 * Usage:
 *   node apps/desktop/scripts/smoke-diagnostics-packaged.mjs --app-out <win-unpacked>
 */
import { _electron as electron } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { desktopRoot, resolveAppOutDir, resolveCliPath } from './smoke-cli-paths.mjs';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--app-out') opts.appOut = argv[++i];
    else if (argv[i] === '--exe') opts.exe = argv[++i];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return opts;
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function normalize(p) { return p.replace(/\\/g, '/').replace(/^\/+/, ''); }
function loadAsar() {
  const desktopRequire = createRequire(join(desktopRoot, 'package.json'));
  const ebReq = createRequire(desktopRequire.resolve('electron-builder/package.json'));
  return createRequire(ebReq.resolve('app-builder-lib/package.json'))('@electron/asar');
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const appOutDir = resolveAppOutDir(opts.appOut);
  let exe = resolveCliPath(opts.exe);
  if (!exe) {
    exe = [join(appOutDir, 'Sparkii.exe'), join(appOutDir, 'sparkii-desktop.exe')].find((p) => existsSync(p));
  }
  assert(exe && existsSync(exe), `packaged executable not found: ${exe ?? '(default)'}`);
  const resourcesDir = join(appOutDir, 'resources');
  const asarPath = join(resourcesDir, 'app.asar');
  assert(existsSync(asarPath), `app.asar missing: ${asarPath}`);
  const asar = loadAsar();
  const files = asar.listPackage(asarPath, { isPack: false }).map(normalize);
  const has = (needle) => files.some((f) => f === needle || f.includes(needle));
  assert(files.includes('dist-electron/main/diagnostics-worker.js'), 'app.asar missing diagnostics-worker.js');
  assert(files.includes('dist-electron/main/index.js'), 'app.asar missing main index.js');
  assert(!has('dist-electron/meta.json'), 'app.asar leaked dist-electron/meta.json');
  assert(!has('document-parse-probe'), 'app.asar leaked test-only document-parse-probe');
  assert(!has('yauzl'), 'app.asar leaked root devDependency yauzl');
  const unpackedBsql = join(resourcesDir, 'app.asar.unpacked', 'node_modules', 'better-sqlite3', 'prebuilds', 'win32-x64.node');
  assert(existsSync(unpackedBsql), `missing unpacked better-sqlite3 native prebuild: ${unpackedBsql}`);
  assert(statSync(unpackedBsql).size > 0, 'unpacked better-sqlite3 prebuild is empty');
  console.log(`[smoke-diagnostics-packaged] asar OK: ${files.length} files, worker present, no meta/probe/yauzl, native=${unpackedBsql}`);

  const root = mkdtempSync(join(tmpdir(), 'sparkii-diag-packaged-'));
  const dataDir = join(root, 'data');
  const userDataDir = join(root, 'user-data');
  const savePath = join(root, 'diagnostics-output.zip');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(userDataDir, { recursive: true });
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
    child.stderr?.on('data', (chunk) => process.stderr.write(`[app:stderr] ${String(chunk)}`));

    // Patch only this isolated packaged test process's main dialog so the real
    // IPC export path can save without user interaction.
    const patched = await app.evaluate(({ dialog }, filePath) => {
      try {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath });
        return dialog.showSaveDialog.toString().includes('filePath');
      } catch {
        try {
          Object.defineProperty(dialog, 'showSaveDialog', { configurable: true, value: async () => ({ canceled: false, filePath }) });
          return true;
        } catch { return false; }
      }
    }, savePath);
    assert(patched === true, 'failed to patch main dialog.showSaveDialog for isolated smoke');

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
        } catch { /* splash closing */ }
      }
      if (!page) await sleep(250);
    }
    assert(page, 'packaged app never exposed window.sparkii');

    const preview = await page.evaluate(() => window.sparkii.diagnosticsPreview({ range: '24h' }));
    assert(preview && typeof preview.previewToken === 'string' && preview.previewToken.length === 32,
      `diagnosticsPreview failed: ${JSON.stringify(preview).slice(0, 800)}`);
    assert(preview.requestEcho && preview.requestEcho.range === '24h', 'preview requestEcho mismatch');
    console.log(`[smoke-diagnostics-packaged] preview OK: token=${preview.previewToken.slice(0, 8)}… problems=${preview.counts.problems} events=${preview.counts.events}`);

    const request = { range: '24h', includeSessions: false };
    const exported = await page.evaluate(({ req, token }) =>
      window.sparkii.diagnosticsExport({ request: req, previewToken: token }),
    { req: request, token: preview.previewToken });
    assert(exported && exported.ok === true, `diagnosticsExport failed: ${JSON.stringify(exported)}`);
    assert(typeof exported.filePath === 'string' && existsSync(exported.filePath), `export file missing: ${JSON.stringify(exported)}`);
    assert(exported.filePath === savePath, 'export did not use isolated save path');
    assert(existsSync(exported.filePath), 'export file missing');
    console.log(`[smoke-diagnostics-packaged] export OK: bundleId=${exported.bundleId} bytes=${exported.bytes} path=${exported.filePath}`);

    const verifyScript = resolve(desktopRoot, '..', '..', 'scripts', 'diagnostics', 'verify-bundle.mjs');
    const verify = spawnSync(process.execPath, [verifyScript, exported.filePath], { encoding: 'utf8', cwd: desktopRoot });
    assert(verify.status === 0 && verify.stdout.includes('VERIFY_OK'),
      `verify-bundle failed (exit ${verify.status}): ${verify.stdout} ${verify.stderr}`);
    console.log(`[smoke-diagnostics-packaged] verify OK: ${verify.stdout.trim()}`);

    const history = await page.evaluate(() => window.sparkii.listDiagnosticsExports());
    assert(Array.isArray(history) && history.some((row) => row && row.action === 'exported' && row.range === '24h'),
      `export audit history missing: ${JSON.stringify(history)}`);
    const errors = await page.evaluate(() => window.sparkii.listErrorPage({ limit: 100 }));
    const errRows = Array.isArray(errors?.rows) ? errors.rows : Array.isArray(errors?.items) ? errors.items : [];
    assert(!errRows.some((row) => String(row?.errorCode ?? '').includes('DIAGNOSTICS_EXPORT_FAILED') || String(row?.message ?? '').includes('诊断包导出失败')),
      `diagnostics export failure recorded in error center: ${JSON.stringify(errRows.slice(0, 3))}`);
    console.log(`[smoke-diagnostics-packaged] history/error-center OK: history=${history.length} errors=${errRows.length}`);
    console.log('SMOKE_DIAGNOSTICS_PACKAGED_WORKER_OK');
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

try {
  await main();
} catch (error) {
  console.error(`[smoke-diagnostics-packaged] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exit(1);
}
