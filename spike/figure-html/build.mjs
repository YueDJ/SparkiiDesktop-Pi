/**
 * Bundle the product modules for the Electron acceptance run.
 * `node spike/figure-html/build.mjs` → `spike/figure-html/out/bundle.mjs`.
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
// esbuild is a devDependency of apps/desktop (not of the workspace root).
const { build } = createRequire(path.join(ROOT, 'apps', 'desktop', 'package.json'))('esbuild');

await build({
  entryPoints: [path.join(HERE, 'entry.ts')],
  outfile: path.join(HERE, 'out', 'bundle.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  // Electron's own module is resolved by the runtime, never bundled.
  external: ['electron'],
  logLevel: 'warning',
  absWorkingDir: ROOT,
});
console.log('[figure-html] bundled → out/bundle.mjs');
