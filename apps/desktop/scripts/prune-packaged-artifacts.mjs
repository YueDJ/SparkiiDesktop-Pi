// Packaged artifact retention + pruning (P1-1; supersedes the P0-B retention manifest).
import { createRequire } from 'node:module';
import {
  existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, rmdirSync, statSync, unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

export const DOCUMENT_PARSE_RETAINED_RESOURCES = Object.freeze([
  'runtime/document-parse/modules.json',
  'runtime/document-parse/checksums.json',
  'runtime/document-parse/README.md',
  'runtime/document-parse/licenses',
]);

export function isRetainedDocumentParsePath(relativePath) {
  const normalized = String(relativePath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/^resources\//, '');
  return DOCUMENT_PARSE_RETAINED_RESOURCES.some((entry) =>
    normalized === entry || normalized.startsWith(`${entry}/`));
}

function normalizeArchivePath(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function targetPrebuildName(platform, arch) {
  return `${platform}-${arch}.node`;
}

/** True when a packaged (asar or unpacked) relative path must be dropped. */
export function shouldPrunePackagedPath(relativePath, options = {}) {
  const rel = normalizeArchivePath(relativePath);
  if (!rel) return false;
  if (isRetainedDocumentParsePath(rel)) return false;
  if (rel.endsWith('.map')) return true;
  if (rel === 'dist-electron/meta.json' || rel === 'meta.json') return true;
  if (rel === 'node_modules/better-sqlite3/deps' || rel.startsWith('node_modules/better-sqlite3/deps/')) return true;
  if (rel.startsWith('node_modules/better-sqlite3/prebuilds/')) {
    const name = rel.slice('node_modules/better-sqlite3/prebuilds/'.length);
    const platform = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    return name !== targetPrebuildName(platform, arch);
  }
  return false;
}

export function loadAsarModule() {
  const desktopRequire = createRequire(join(process.cwd(), 'apps', 'desktop', 'package.json'));
  const candidates = [];
  try { candidates.push(createRequire(join(process.cwd(), 'apps', 'desktop', 'scripts', 'prune-packaged-artifacts.mjs'))('@electron/asar')); } catch { /* optional direct dep */ }
  try {
    const ebReq = createRequire(desktopRequire.resolve('electron-builder/package.json'));
    candidates.push(createRequire(ebReq.resolve('app-builder-lib/package.json'))('@electron/asar'));
  } catch { /* try relative to electron-builder next */ }
  for (const mod of candidates) if (mod && typeof mod.listPackage === 'function') return mod;
  throw new Error('@electron/asar is required to prune app.asar');
}

function pruneEmptyDirs(rootDir) {
  if (!existsSync(rootDir)) return;
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = join(dir, entry.name);
      visit(full);
      if (readdirSync(full).length === 0) rmdirSync(full);
    }
  };
  visit(rootDir);
}

function walkFiles(rootDir) {
  const out = [];
  if (!existsSync(rootDir)) return out;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() || entry.isSymbolicLink()) out.push(full);
    }
  };
  walk(rootDir);
  return out;
}

function dirSizeAndCount(dir) {
  const files = walkFiles(dir);
  let bytes = 0;
  for (const file of files) {
    try { bytes += statSync(file).size; } catch { /* best effort */ }
  }
  return { bytes, files: files.length };
}

function toPosix(value) { return value.replace(/\\/g, '/'); }

function escapeGlobPath(value) {
  return toPosix(value).replace(/([\\{}[\]*?])/g, '\\$1');
}

/** Prune app.asar and app.asar.unpacked in place, returning measured sizes/counts. */
export async function prunePackagedArtifacts(options) {
  const appOutDir = options?.appOutDir;
  if (!appOutDir) throw new Error('prunePackagedArtifacts requires appOutDir');
  const resourcesDir = join(appOutDir, 'resources');
  const asarPath = join(resourcesDir, 'app.asar');
  const unpackedDir = `${asarPath}.unpacked`;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const matchOptions = { platform, arch };
  const stats = { removedFromAsar: 0, removedFromUnpacked: 0, asarBytesBefore: 0, asarBytesAfter: 0 };

  if (existsSync(asarPath)) {
    stats.asarBytesBefore = statSync(asarPath).size;
    const asar = options.asarModule ?? loadAsarModule();
    // Original unpacked file list preserves the asarUnpack markers across repacking.
    const originalUnpacked = new Set(
      walkFiles(unpackedDir).map((file) => toPosix(relative(unpackedDir, file))),
    );

    const staging = mkdtempSync(join(tmpdir(), 'sparkii-asar-prune-'));
    try {
      asar.extractAll(asarPath, staging);
      // Extract-all also materializes the original unpacked files when present.
      for (const file of walkFiles(staging)) {
        const rel = toPosix(relative(staging, file));
        if (shouldPrunePackagedPath(rel, matchOptions)) {
          unlinkSync(file);
          stats.removedFromAsar += 1;
        }
      }
      pruneEmptyDirs(staging);
      const keptUnpacked = [...originalUnpacked].filter((rel) => {
        const stale = shouldPrunePackagedPath(rel, matchOptions);
        if (stale) stats.removedFromUnpacked += 1;
        return !stale;
      });

      if (existsSync(asarPath)) rmSync(asarPath, { force: true });
      if (existsSync(unpackedDir)) rmSync(unpackedDir, { recursive: true, force: true });
      asar.uncache?.(asarPath);
      asar.uncacheAll?.();

      const unpackPatterns = keptUnpacked.map((rel) => `**/${escapeGlobPath(rel)}`);
      const unpackPattern = unpackPatterns.length === 0
        ? undefined
        : (unpackPatterns.length === 1 ? unpackPatterns[0] : `{${unpackPatterns.join(',')}}`);
      await asar.createPackageWithOptions(staging, asarPath, {
        ...(unpackPattern ? { unpack: unpackPattern } : {}),
      });
      asar.uncache?.(asarPath);
      asar.uncacheAll?.();
      stats.asarBytesAfter = statSync(asarPath).size;
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } else if (existsSync(unpackedDir)) {
    // asar disabled: still prune the unpacked tree directly.
    for (const file of walkFiles(unpackedDir)) {
      const rel = toPosix(relative(unpackedDir, file));
      if (shouldPrunePackagedPath(rel, matchOptions)) {
        unlinkSync(file);
        stats.removedFromUnpacked += 1;
      }
    }
  }

  const asarFiles = existsSync(asarPath) && options.asarModule !== null
    ? safeListAsar(options.asarModule ?? loadAsarModule(), asarPath)
    : [];
  const unpackedStats = dirSizeAndCount(unpackedDir);
  return {
    ...stats,
    asarBytes: existsSync(asarPath) ? statSync(asarPath).size : 0,
    asarFileCount: asarFiles.length,
    unpackedBytes: unpackedStats.bytes,
    unpackedFiles: walkFiles(unpackedDir).map((f) => toPosix(relative(unpackedDir, f))).sort(),
    unpackedFileCount: unpackedStats.files,
  };
}

function safeListAsar(asar, asarPath) {
  try {
    return asar.listPackage(asarPath, { isPack: false }).map(normalizeArchivePath).filter(Boolean);
  } catch {
    return [];
  }
}

/** Post-packaging hard assertions (§8.4 P1-1). Throws on any violation. */
export async function assertPackagedArtifacts(options) {
  const appOutDir = options?.appOutDir;
  if (!appOutDir) throw new Error('assertPackagedArtifacts requires appOutDir');
  const resourcesDir = join(appOutDir, 'resources');
  const asarPath = join(resourcesDir, 'app.asar');
  const unpackedDir = `${asarPath}.unpacked`;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const asar = options.asarModule ?? loadAsarModule();
  const failures = [];
  if (!existsSync(asarPath)) failures.push(`missing app.asar: ${asarPath}`);
  const asarFiles = existsSync(asarPath) ? safeListAsar(asar, asarPath) : [];
  const unpackedFiles = walkFiles(unpackedDir).map((file) => toPosix(relative(unpackedDir, file)));
  const allFiles = [...asarFiles, ...unpackedFiles];
  for (const rel of allFiles) {
    if (shouldPrunePackagedPath(rel, { platform, arch })) failures.push(`pruned artifact still present: ${rel}`);
  }
  if (allFiles.some((rel) => normalizeArchivePath(rel) === 'dist-electron/meta.json')) {
    failures.push('dist-electron/meta.json leaked into package');
  }
  const expectedNative = targetPrebuildName(platform, arch);
  if (!allFiles.some((rel) => rel.endsWith(`better-sqlite3/prebuilds/${expectedNative}`))) {
    failures.push(`missing better-sqlite3 prebuild: ${expectedNative}`);
  }
  if (!allFiles.some((rel) => /(^|\/)(LICENSE|NOTICE)[^/]*$/i.test(rel))) {
    failures.push('missing LICENSE/NOTICE');
  }
  const asarBytes = existsSync(asarPath) ? statSync(asarPath).size : 0;
  const maxBytes = options.maxAsarBytes ?? 190 * 1024 * 1024;
  if (asarBytes > maxBytes) failures.push(`app.asar too large: ${asarBytes} > ${maxBytes}`);
  for (const required of DOCUMENT_PARSE_RETAINED_RESOURCES) {
    const target = join(resourcesDir, required);
    if (!existsSync(target)) failures.push(`missing retained resource: resources/${required}`);
  }
  if (existsSync(join(resourcesDir, 'runtime', 'document-parse', 'modules.json'))) {
    try {
      const parsed = JSON.parse(readFileSync(join(resourcesDir, 'runtime', 'document-parse', 'modules.json'), 'utf8'));
      const ids = (parsed.modules ?? []).map((m) => m.id);
      for (const id of ['baseline', 'seal', 'formula', 'chart']) {
        if (!ids.includes(id)) failures.push(`modules.json missing module: ${id}`);
      }
    } catch (error) {
      failures.push(`modules.json not parseable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length) throw new Error(`packaged artifact assertions failed:\n- ${failures.join('\n- ')}`);
  const unpackedStats = dirSizeAndCount(unpackedDir);
  return {
    ok: true,
    asarBytes,
    asarFileCount: asarFiles.length,
    unpackedBytes: unpackedStats.bytes,
    unpackedFileCount: unpackedStats.files,
    unpackedFiles: unpackedFiles.sort(),
  };
}

const isMain = (() => {
  try {
    return process.argv[1] && toPosix(process.argv[1]).endsWith('/scripts/prune-packaged-artifacts.mjs');
  } catch { return false; }
})();
if (isMain) {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--app-out');
  const appOutDir = idx >= 0 ? args[idx + 1] : undefined;
  if (!appOutDir) {
    console.error('usage: node scripts/prune-packaged-artifacts.mjs --app-out <win-unpacked>');
    process.exit(2);
  }
  const result = await prunePackagedArtifacts({ appOutDir });
  const checked = await assertPackagedArtifacts({ appOutDir });
  console.log(JSON.stringify({ prune: result, assert: checked }, null, 2));
}
