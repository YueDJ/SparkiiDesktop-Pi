/**
 * Run the acceptance renderer with the repo-local Electron binary.
 * `node spike/figure-html/run.mjs` (build first: `node spike/figure-html/build.mjs`).
 */
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const electron = createRequire(path.join(ROOT, 'apps', 'desktop', 'package.json'))('electron');
const child = spawn(electron, ['--no-sandbox', path.join(HERE, 'render.mjs')], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
});
child.on('exit', (code) => process.exit(code ?? 1));
