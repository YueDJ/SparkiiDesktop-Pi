/*
 * item 381-8 packaged smoke (asar shape + real packaged app IPC smoke).
 *
 * v5 responsibilities (does NOT dynamic-import the main entry or call consumer
 * functions from app.asar):
 *   1. Verify app.asar contains dist-electron/main/chunks/ and that the
 *      mammoth/xlsx CJS chunks expose their APIs through default unwrap;
 *   2. Verify the test-only document-parse-probe asset is absent from app.asar
 *      (it must never ship);
 *   3. Launch the real packaged app smoke (smoke-doc-parse-packaged.mjs) in an
 *      isolated data dir/user-data dir unless --skip-ipc is explicitly passed.
 *
 * Usage (from apps/desktop, after packaging):
 *   node scripts/smoke-doc-parse-bundle.mjs --app-out out/win-unpacked
 *   node scripts/smoke-doc-parse-bundle.mjs --app-asar out/win-unpacked/resources/app.asar --exe out/win-unpacked/Sparkii.exe
 *   node scripts/smoke-doc-parse-bundle.mjs --app-out out/win-unpacked --skip-ipc
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-ipc') opts.skipIpc = true;
    else if (arg === '--app-out') opts.appOut = argv[++i];
    else if (arg === '--app-asar') opts.appAsar = argv[++i];
    else if (arg === '--exe') opts.exe = argv[++i];
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function loadAsar() {
  const desktopRequire = createRequire(join(desktopRoot, 'package.json'));
  const candidates = [];
  try { candidates.push(desktopRequire('@electron/asar')); } catch { /* optional direct dep */ }
  try {
    const ebReq = createRequire(desktopRequire.resolve('electron-builder/package.json'));
    candidates.push(createRequire(ebReq.resolve('app-builder-lib/package.json'))('@electron/asar'));
  } catch { /* try next */ }
  for (const mod of candidates) {
    if (mod && typeof mod.listPackage === 'function' && typeof mod.extractFile === 'function') return mod;
  }
  throw new Error('@electron/asar is required to inspect app.asar');
}

function normalize(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const appOutDir = opts.appOut ? (opts.appOut.startsWith('.') || !/^[A-Za-z]:/.test(opts.appOut) ? join(desktopRoot, opts.appOut) : opts.appOut) : join(desktopRoot, 'out', 'win-unpacked');
  const asarPath = opts.appAsar
    ? (/^[A-Za-z]:/.test(opts.appAsar) || opts.appAsar.startsWith('/') ? opts.appAsar : join(desktopRoot, opts.appAsar))
    : join(appOutDir, 'resources', 'app.asar');
  if (!existsSync(asarPath)) throw new Error(`app.asar not found: ${asarPath}`);

  const asar = loadAsar();
  const rawFiles = asar.listPackage(asarPath, { isPack: false });
  const rawByNormalized = new Map(rawFiles.map((raw) => [normalize(raw), raw.replace(/^[\\/]+/, '')]));
  const files = [...rawByNormalized.keys()].filter(Boolean);
  const chunks = files.filter((p) => /^dist-electron\/main\/chunks\/[^/]+\.js$/.test(p));
  if (chunks.length === 0) throw new Error('app.asar missing dist-electron/main/chunks/*.js');
  const indexEntry = files.find((p) => p === 'dist-electron/main/index.js');
  if (!indexEntry) throw new Error('app.asar missing dist-electron/main/index.js');

  const probeLeaks = files.filter((p) => /document-parse-probe|probe-runner/.test(p));
  if (probeLeaks.length > 0) throw new Error(`test-only probe leaked into app.asar: ${probeLeaks.slice(0, 5).join(', ')}`);

  const libChunks = chunks.filter((p) => /\/chunks\/lib-[^/]+\.js$/.test(p));
  const xlsxChunks = chunks.filter((p) => /\/chunks\/xlsx-[^/]+\.js$/.test(p));
  if (libChunks.length === 0) throw new Error('app.asar missing mammoth chunks/lib-*.js');
  if (xlsxChunks.length === 0) throw new Error('app.asar missing xlsx chunks/xlsx-*.js');

  // Extract chunks to a temp dir with ESM package.json and import the real modules.
  const tempRoot = mkdtempSync(join(tmpdir(), 'sparkii-doc-parse-asar-'));
  try {
    writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
    for (const rel of chunks) {
      const targetRel = rel.replace(/^dist-electron\/main\//, '');
      const target = join(tempRoot, targetRel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, asar.extractFile(asarPath, rawByNormalized.get(rel)));
    }
    const mammothHits = [];
    for (const rel of libChunks) {
      const name = basename(rel);
      const ns = await import(pathToFileURL(join(tempRoot, 'chunks', name)).href);
      const resolved = ns.default ?? ns;
      if (typeof resolved?.images?.imgElement === 'function'
        && typeof resolved?.convertToHtml === 'function'
        && typeof resolved?.extractRawText === 'function') {
        mammothHits.push({ name, defaultOnly: typeof ns.images === 'undefined' && ns.default != null });
      }
    }
    if (mammothHits.length === 0) {
      throw new Error('app.asar mammoth chunk missing (ns.default ?? ns).images.imgElement/convertToHtml after default unwrap');
    }
    const xlsxHits = [];
    for (const rel of xlsxChunks) {
      const name = basename(rel);
      const ns = await import(pathToFileURL(join(tempRoot, 'chunks', name)).href);
      const resolved = ns.default ?? ns;
      if (typeof resolved?.read === 'function') {
        xlsxHits.push({ name, defaultOnly: typeof ns.read === 'undefined' && ns.default != null });
      }
    }
    if (xlsxHits.length === 0) {
      throw new Error('app.asar xlsx chunk missing (ns.default ?? ns).read after default unwrap');
    }
    console.log(`[smoke-doc-parse-bundle] app.asar OK: ${files.length} files, ${chunks.length} main chunks`);
    console.log(`[smoke-doc-parse-bundle] mammoth chunk shape OK: ${JSON.stringify(mammothHits)}`);
    console.log(`[smoke-doc-parse-bundle] xlsx chunk shape OK: ${JSON.stringify(xlsxHits)}`);
    console.log('[smoke-doc-parse-bundle] test-only probe absent from app.asar: OK');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  if (opts.skipIpc) {
    console.log('[smoke-doc-parse-bundle] WARNING: --skip-ipc passed; Track A packaged IPC smoke NOT executed');
    console.log('SMOKE_DOC_PARSE_BUNDLE_SHAPE_ONLY_OK');
    return;
  }

  let exe = opts.exe;
  if (exe) {
    exe = /^[A-Za-z]:/.test(exe) || exe.startsWith('/') ? exe : join(desktopRoot, exe);
  } else {
    const candidates = [join(appOutDir, 'Sparkii.exe'), join(appOutDir, 'sparkii-desktop.exe')];
    exe = candidates.find((candidate) => existsSync(candidate));
  }
  if (!exe || !existsSync(exe)) {
    throw new Error(`packaged executable not found under ${appOutDir}; pass --exe <path> or build with pnpm dist`);
  }
  const ipcSmoke = join(desktopRoot, 'scripts', 'smoke-doc-parse-packaged.mjs');
  if (!existsSync(ipcSmoke)) throw new Error(`missing Track A packaged IPC smoke script: ${ipcSmoke}`);
  console.log(`[smoke-doc-parse-bundle] launching Track A packaged IPC smoke: ${exe}`);
  execFileSync(process.execPath, [ipcSmoke, '--exe', exe], { cwd: desktopRoot, stdio: 'inherit', timeout: 300_000 });
  console.log('SMOKE_DOC_PARSE_BUNDLE_OK (asar shape + packaged IPC smoke)');
}

try {
  await main();
} catch (error) {
  console.error(`[smoke-doc-parse-bundle] FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exit(1);
}
