// P1-5 dependency usage matrix: cross-check package.json against source/scripts/metafile references.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const DESKTOP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_DIRS = ['electron', 'src', 'agents', 'shared', 'scripts', 'test', 'e2e'];
const CONFIG_FILES = ['vite.config.ts', 'vitest.contract-eval.config.ts', 'electron-builder.config.mjs', 'tsconfig.json', 'tsconfig.electron.json'];
const TEXT_EXT = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|json|md)$/;

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'dist-electron' || entry.name === 'out') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && TEXT_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

function packageNameFromSpecifier(spec) {
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  return spec.split('/')[0];
}

function collectImportSpecifiers(text) {
  const out = new Set();
  for (const re of [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const match of text.matchAll(re)) out.add(match[1]);
  }
  return out;
}

export function buildDependencyMatrix(desktopRoot = DESKTOP_ROOT) {
  const pkg = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8'));
  const files = SCAN_DIRS.flatMap((dir) => walk(join(desktopRoot, dir)));
  for (const file of CONFIG_FILES) {
    const full = join(desktopRoot, file);
    if (existsSync(full) && statSync(full).isFile()) files.push(full);
  }
  const importsByFile = new Map();
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    importsByFile.set(relative(desktopRoot, file).replace(/\\/g, '/'), collectImportSpecifiers(content));
  }
  let metafilePackages = new Set();
  const metaPath = join(desktopRoot, 'dist-electron', 'meta.json');
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      metafilePackages = new Set();
      for (const out of Object.values(meta.outputs ?? {})) {
        for (const input of Object.keys(out.inputs ?? {})) {
          const match = input.match(/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/);
          if (match) metafilePackages.add(match[1]);
        }
        for (const imp of out.imports ?? []) {
          if (imp.external) metafilePackages.add(packageNameFromSpecifier(imp.path));
        }
      }
    } catch { /* optional build artifact */ }
  }
  const rows = [];
  for (const [kind, deps] of [['dependencies', pkg.dependencies ?? {}], ['devDependencies', pkg.devDependencies ?? {}]]) {
    for (const name of Object.keys(deps).sort()) {
      const importedBy = [];
      for (const [file, specs] of importsByFile) {
        for (const spec of specs) {
          if (packageNameFromSpecifier(spec) === name) {
            importedBy.push(file);
            break;
          }
        }
      }
      const typePackage = name.startsWith('@types/');
      const baseForTypes = typePackage ? name.slice('@types/'.length).replace(/^react-dom$/, 'react-dom') : '';
      const used = importedBy.length > 0
        || (typePackage && (Boolean(pkg.dependencies?.[baseForTypes] || pkg.devDependencies?.[baseForTypes] || pkg.dependencies?.[baseForTypes.replace(/-/g, '')])))
        || ['typescript', 'electron', 'electron-builder', 'esbuild', 'vite', 'jsdom', 'postject'].includes(name)
        || (metafilePackages.has(name));
      rows.push({ kind, name, used, importedBy, metafile: metafilePackages.has(name) });
    }
  }
  return rows;
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/scripts/dependency-matrix.mjs')) {
  console.log(JSON.stringify(buildDependencyMatrix(), null, 2));
}
