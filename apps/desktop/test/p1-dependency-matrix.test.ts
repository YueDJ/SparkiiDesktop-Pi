import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildDependencyMatrix } from '../scripts/dependency-matrix.mjs';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(desktopRoot, '..', '..');

describe('P1-5 dependency matrix + redaction single implementation', () => {
  it('all runtime dependencies are referenced by source/scripts/metafile (no unexplained deletions)', () => {
    const rows = buildDependencyMatrix() as Array<{
      kind: string; name: string; used: boolean; importedBy: string[]; metafile: boolean;
    }>;
    const pkg = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>; devDependencies: Record<string, string>;
    };
    const runtime = rows.filter((row) => row.kind === 'dependencies');
    expect(runtime.map((row) => row.name).sort()).toEqual(Object.keys(pkg.dependencies).sort());
    for (const row of runtime) {
      expect(row.used, `unused runtime dependency: ${row.name}`).toBe(true);
    }
    const dev = rows.filter((row) => row.kind === 'devDependencies');
    expect(dev.map((row) => row.name).sort()).toEqual(Object.keys(pkg.devDependencies).sort());
    for (const row of dev) {
      expect(row.used, `unused dev dependency: ${row.name}`).toBe(true);
    }
  });

  it('redaction primitives have exactly one definition (redaction-core)', () => {
    const roots = [join(repoRoot, 'packages', 'approval', 'src'), join(desktopRoot, 'electron', 'main')];
    const definitions = new Map<string, string[]>();
    const names = ['findMatches', 'solveMarker', 'redactionVariants', 'fingerprintText'];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'test' && entry.name !== 'node_modules') walk(full);
          continue;
        }
        if (!entry.isFile() || !/\.(?:ts|tsx)$/.test(entry.name)) continue;
        const text = readFileSync(full, 'utf8');
        for (const name of names) {
          if (new RegExp(`(?:export\\s+)?function\\s+${name}\\b`).test(text)) {
            const rel = full.replace(/\\/g, '/');
            definitions.set(name, [...(definitions.get(name) ?? []), rel]);
          }
        }
      }
    };
    for (const root of roots) if (existsSync(root)) walk(root);
    for (const name of names) {
      expect(definitions.get(name), name).toEqual([
        join(repoRoot, 'packages', 'approval', 'src', 'redaction-core.ts').replace(/\\/g, '/'),
      ]);
    }
  });

  it('lockfile / pnpm policy files stay present (no accidental native strategy change)', () => {
    expect(existsSync(join(repoRoot, 'pnpm-lock.yaml'))).toBe(true);
    const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      packageManager?: string; pnpm?: { neverBuiltDependencies?: string[] };
    };
    expect(rootPkg.packageManager).toContain('pnpm@9.15.0');
    expect(rootPkg.pnpm?.neverBuiltDependencies).toContain('better-sqlite3');
    expect(existsSync(join(desktopRoot, 'scripts', 'install-native-deps.mjs'))).toBe(true);
  });
});
