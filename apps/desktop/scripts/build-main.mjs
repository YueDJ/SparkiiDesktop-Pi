/*
 * Build the Electron main / preload / pi-runtime bundles.
 *
 * P1-1 (B10 + V2-B6):
 *  - main uses outdir + splitting + metafile so local dynamic imports become real
 *    chunks under dist-electron/main/chunks/*; entry stays dist-electron/main/index.js
 *    (package.json main contract unchanged).
 *  - path-sensitive modules (see electron/main/path-bases.ts) must stay in the entry
 *    chunk; tests assert they never appear under chunks/.
 *  - preload stays a single CJS file.
 *  - pi-runtime is a single unified entry (fork + utility transport selected at runtime)
 *    so the two former ~15 MB near-duplicate bundles collapse into one.
 *
 * Replaces the four chained esbuild CLI calls in the old build:main script.
 * The reason is portability of the §5.4 build-time injection:
 * __SPARKII_UPDATE_URL__ must default to an EMPTY STRING when SPARKII_UPDATE_URL is
 * unset (=> automatic checks disabled), on both POSIX sh and Windows cmd.exe.
 * Shell-based `--define:K="$VAR"` cannot do that on cmd.exe. Using esbuild's JS API
 * with JSON.stringify() gives an exact, shell-independent string constant.
 *
 * Run from apps/desktop: node scripts/build-main.mjs
 */
import { build } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const CREATE_REQUIRE_BANNER =
  "import { createRequire as nodeCreateRequire } from 'module'; const require = nodeCreateRequire(import.meta.url);";

// §5.4: build-time default update source URL; runtime settings.update.baseUrl
// overrides it. Empty string means "auto check disabled until the user fills
// in an address". Never put a real server IP in the repository.
const updateUrl = process.env.SPARKII_UPDATE_URL ?? '';

// §6.3 / §8.3: release public keys are compiled in. The private key never
// enters the repo or the build machine's env; the publisher points this at a
// public-key JSON produced by scripts/release-keys.mjs. Unset => empty map =>
// every manifest fails verification (fail closed), never "accept unsigned".
const releaseKeysFile = process.env.SPARKII_RELEASE_KEYS_FILE ?? '';
let releaseKeys = '';
if (releaseKeysFile) {
  releaseKeys = readFileSync(releaseKeysFile, 'utf8');
  if (!releaseKeys.trim()) {
    throw new Error(`SPARKII_RELEASE_KEYS_FILE is empty: ${releaseKeysFile}`);
  }
}

const define = {
  __SPARKII_UPDATE_URL__: JSON.stringify(updateUrl),
  __SPARKII_RELEASE_PUBLIC_KEYS__: JSON.stringify(releaseKeys),
};

const esm = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  // pdfjs-dist is dynamically imported during export page measurement; keep external so
  // its ESM + worker bundle resolves from node_modules in the packaged asar.
  // Never add a new external without packaged-asar verification.
  external: ['electron', 'better-sqlite3', 'pdfjs-dist'],
  banner: { js: CREATE_REQUIRE_BANNER },
  define,
};

const mainResult = await build({
  ...esm,
  entryPoints: ['electron/main/index.ts'],
  outdir: 'dist-electron/main',
  entryNames: 'index',
  chunkNames: 'chunks/[name]-[hash]',
  splitting: true,
  metafile: true,
  logLevel: 'silent',
});

const metaPath = join(desktopRoot, 'dist-electron', 'meta.json');
mkdirSync(dirname(metaPath), { recursive: true });
writeFileSync(metaPath, JSON.stringify(mainResult.metafile, null, 2), 'utf8');

const mainOutputs = Object.entries(mainResult.metafile.outputs)
  .filter(([file]) => file.startsWith('dist-electron/main/'))
  .map(([file, out]) => ({ file, bytes: out.bytes }))
  .sort((a, b) => a.file.localeCompare(b.file));
for (const out of mainOutputs) {
  console.log(`bundled ${out.file} (${out.bytes} bytes)`);
}
const chunkCount = mainOutputs.filter((out) => out.file.includes('/chunks/')).length;
console.log(`main chunks: ${chunkCount}; metafile: dist-electron/meta.json`);

await build({
  ...esm,
  // Diagnostics worker: externalize native/CJS deps (loaded via createRequire/default import).
  external: ['electron', 'better-sqlite3', 'jszip', 'pdfjs-dist'],
  entryPoints: ['electron/main/diagnostics/diagnostics-worker.ts'],
  outfile: 'dist-electron/main/diagnostics-worker.js',
  logLevel: 'silent',
});
console.log('bundled dist-electron/main/diagnostics-worker.js');

await build({
  entryPoints: ['electron/preload/index.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  define,
  outfile: 'dist-electron/preload/index.cjs',
});
console.log('bundled dist-electron/preload/index.cjs');

await build({
  ...esm,
  entryPoints: ['electron/pi-runtime/entry.ts'],
  outfile: 'dist-electron/pi-runtime/entry.js',
});
console.log('bundled dist-electron/pi-runtime/entry.js');

console.log(`__SPARKII_UPDATE_URL__ = ${JSON.stringify(updateUrl)}`);
console.log(`__SPARKII_RELEASE_PUBLIC_KEYS__ = ${releaseKeys ? `inlined from ${releaseKeysFile}` : '(unset => verification fails closed)'}`);
