import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { computePathBases } from '../electron/main/path-bases.js';
import {
  DOCUMENT_PARSE_RETAINED_RESOURCES,
  assertPackagedArtifacts,
  loadAsarModule,
  prunePackagedArtifacts,
  shouldPrunePackagedPath,
} from '../scripts/prune-packaged-artifacts.mjs';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(desktopRoot, 'dist-electron');
const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

beforeAll(() => {
  // Build the actual main/preload/pi-runtime bundles and metafile for assertions.
  rmSync(distDir, { recursive: true, force: true });
  execFileSync(process.execPath, ['scripts/build-main.mjs'], { cwd: desktopRoot, stdio: 'pipe' });
}, 180_000);

describe('P1-1 build-main splitting + path-sensitive invariants', () => {
  it('emits index.js, chunks, CJS preload and a single unified pi-runtime entry <= 18MB', () => {
    const mainEntry = join(distDir, 'main', 'index.js');
    const preload = join(distDir, 'preload', 'index.cjs');
    const piRuntime = join(distDir, 'pi-runtime');
    expect(existsSync(mainEntry)).toBe(true);
    expect(existsSync(preload)).toBe(true);
    expect(existsSync(join(piRuntime, 'entry.js'))).toBe(true);
    expect(existsSync(join(piRuntime, 'utility-entry.js'))).toBe(false);
    expect(existsSync(join(piRuntime, 'fork-entry.js'))).toBe(false);

    const preloadSource = readFileSync(preload, 'utf8');
    expect(preloadSource).toMatch(/require\(/);
    expect(preloadSource).not.toMatch(/^import\s/m);

    const piFiles = readdirSync(piRuntime).filter((name) => name.endsWith('.js'));
    expect(piFiles).toEqual(['entry.js']);
    const piBytes = piFiles.reduce((sum, name) => sum + statSync(join(piRuntime, name)).size, 0);
    expect(piBytes).toBeLessThanOrEqual(18 * 1024 * 1024);
  });

  it('metafile proves local dynamic chunk not in initial entry and path-sensitive modules stay in entry', () => {
    const metaPath = join(distDir, 'meta.json');
    expect(existsSync(metaPath)).toBe(true);
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      outputs: Record<string, { bytes: number; inputs: Record<string, unknown>; imports: Array<{ path: string; kind: string }> }>;
    };
    const entry = 'dist-electron/main/index.js';
    expect(meta.outputs[entry]).toBeTruthy();

    const initial = new Set<string>();
    const stack = [entry];
    while (stack.length) {
      const file = stack.pop()!;
      if (initial.has(file)) continue;
      initial.add(file);
      const out = meta.outputs[file];
      if (!out) continue;
      for (const imp of out.imports) {
        if (imp.kind === 'import-statement' || imp.kind === 'require-call') stack.push(imp.path);
      }
    }

    const pathSensitive = [
      'electron/main/index.ts',
      'electron/main/runtime.ts',
      'electron/main/document-parse-layout.ts',
      'electron/main/document-parse-modules.ts',
      'electron/main/update/installer.ts',
      'electron/main/update/updater-adapter.ts',
      'electron/main/path-bases.ts',
    ];
    for (const mod of pathSensitive) {
      const owners = Object.entries(meta.outputs)
        .filter(([, out]) => Object.prototype.hasOwnProperty.call(out.inputs, mod))
        .map(([file]) => file);
      expect(owners, mod).toEqual([entry]);
    }

    const localDynamicChunk = Object.entries(meta.outputs).find(([file, out]) =>
      file.includes('/chunks/')
      && out.inputs['electron/main/security/docx-compile-service.ts'] !== undefined
      && Object.values(meta.outputs).some((fromOut) =>
        fromOut.imports.some((imp) => imp.path === file && imp.kind === 'dynamic-import')));
    expect(localDynamicChunk).toBeTruthy();
    expect(initial.has(localDynamicChunk![0])).toBe(false);
    const entryDynamic = meta.outputs[entry]!.imports.some((imp) =>
      imp.kind === 'dynamic-import' && imp.path === localDynamicChunk![0]);
    expect(entryDynamic).toBe(true);
  });

  it('resolves stable path bases from injected module URL / resources root', () => {
    const fakeModule = pathToFileURL(join(desktopRoot, 'dist-electron', 'main', 'path-bases.js')).href;
    const bases = computePathBases(fakeModule, { SPARKII_RESOURCES_PATH: 'C:/pkg/resources' }, undefined);
    expect(bases.mainDir.replace(/\\/g, '/')).toContain('/dist-electron/main');
    expect(bases.repoRoot.replace(/\\/g, '/').endsWith('/apps/desktop')).toBe(true);
    expect(bases.resourcesRoot).toBe('C:/pkg/resources');
    const proc = computePathBases(fakeModule, {}, 'C:/proc/resources');
    expect(proc.resourcesRoot).toBe('C:/proc/resources');
  });

  it('electron-builder config excludes meta.json and wires afterPack prune/assert', async () => {
    const mod = await import(/* @vite-ignore */ pathToFileURL(join(desktopRoot, 'electron-builder.config.mjs')).href) as {
      default: { files: string[]; afterPack?: unknown; extraResources: Array<{ from: string; to: string }> };
    };
    expect(mod.default.files).toContain('!dist-electron/meta.json');
    expect(typeof mod.default.afterPack).toBe('function');
    const blob = JSON.stringify(mod.default.extraResources);
    for (const entry of DOCUMENT_PARSE_RETAINED_RESOURCES.slice(0, 3)) {
      expect(blob).toContain(entry.split('/').slice(1).join('/'));
    }
    expect(blob).toContain('runtime/document-parse/licenses');
  });
});

describe('P1-1 prune packaged artifacts (asar + unpacked)', () => {
  it('path predicate removes maps/meta/deps/non-target prebuilds but keeps retained resources and licenses', () => {
    expect(shouldPrunePackagedPath('assets/app.js.map', { platform: 'win32', arch: 'x64' })).toBe(true);
    expect(shouldPrunePackagedPath('dist-electron/meta.json', { platform: 'win32', arch: 'x64' })).toBe(true);
    expect(shouldPrunePackagedPath('node_modules/better-sqlite3/deps/sqlite3/sqlite3.c', { platform: 'win32', arch: 'x64' })).toBe(true);
    expect(shouldPrunePackagedPath('node_modules/better-sqlite3/prebuilds/linux-x64.node', { platform: 'win32', arch: 'x64' })).toBe(true);
    expect(shouldPrunePackagedPath('node_modules/better-sqlite3/prebuilds/win32-x64.node', { platform: 'win32', arch: 'x64' })).toBe(false);
    expect(shouldPrunePackagedPath('node_modules/better-sqlite3/LICENSE', { platform: 'win32', arch: 'x64' })).toBe(false);
    for (const kept of DOCUMENT_PARSE_RETAINED_RESOURCES) {
      expect(shouldPrunePackagedPath(kept, { platform: 'win32', arch: 'x64' }), kept).toBe(false);
    }
    expect(shouldPrunePackagedPath('runtime/document-parse/licenses/NOTICE.txt', { platform: 'win32', arch: 'x64' })).toBe(false);
  });

  it('prunes an asar/unpacked fixture and satisfies packaged assertions', async () => {
    const asar = loadAsarModule();
    const appOutDir = tempDir('sparkii-pack-out-');
    const resources = join(appOutDir, 'resources');
    const src = tempDir('sparkii-pack-src-');
    const write = (rel: string, content = 'x') => {
      const full = join(src, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    write('index.js', 'console.log(1)');
    write('assets/app.js.map', '{}');
    write('dist-electron/meta.json', '{}');
    write('node_modules/pdfjs-dist/build/pdf.mjs', 'export default 1');
    write('node_modules/pdfjs-dist/build/pdf.mjs.map', '{}');
    write('node_modules/better-sqlite3/LICENSE', 'MIT');
    write('node_modules/better-sqlite3/deps/sqlite3/sqlite3.c', 'sqlite');
    write('node_modules/better-sqlite3/prebuilds/win32-x64.node', 'WIN64');
    write('node_modules/better-sqlite3/prebuilds/linux-x64.node', 'LINUX');
    write('node_modules/better-sqlite3/prebuilds/win32-arm64.node', 'ARM64');

    mkdirSync(resources, { recursive: true });
    const asarPath = join(resources, 'app.asar');
    await asar.createPackageWithOptions(src, asarPath, { unpack: '**/win32-x64.node' });
    expect(existsSync(`${asarPath}.unpacked`)).toBe(true);

    const docDir = join(resources, 'runtime', 'document-parse');
    mkdirSync(join(docDir, 'licenses'), { recursive: true });
    writeFileSync(join(docDir, 'modules.json'), JSON.stringify({
      modules: [{ id: 'baseline' }, { id: 'seal' }, { id: 'formula' }, { id: 'chart' }],
    }));
    writeFileSync(join(docDir, 'checksums.json'), '{}');
    writeFileSync(join(docDir, 'README.md'), '# doc');
    writeFileSync(join(docDir, 'licenses', 'README.md'), 'licenses');

    const result = await prunePackagedArtifacts({ appOutDir, platform: 'win32', arch: 'x64' });
    expect(result.removedFromAsar).toBeGreaterThan(0);
    expect(typeof result.unpackedFileCount).toBe('number');
    expect(result.unpackedFileCount).toBe(1);
    const leftAsar = asar.listPackage(asarPath, { isPack: false }).map((p: string) => p.replace(/\\/g, '/').replace(/^\/+/, ''));
    expect(leftAsar.some((p: string) => p.endsWith('.map'))).toBe(false);
    expect(leftAsar.some((p: string) => p.includes('dist-electron/meta.json'))).toBe(false);
    expect(leftAsar.some((p: string) => p.includes('better-sqlite3/deps'))).toBe(false);
    expect(leftAsar.some((p: string) => p.includes('prebuilds/linux-x64.node'))).toBe(false);
    expect(leftAsar.some((p: string) => p.includes('prebuilds/win32-arm64.node'))).toBe(false);
    expect(leftAsar.some((p: string) => p.includes('pdfjs-dist/build/pdf.mjs'))).toBe(true);
    expect(leftAsar.some((p: string) => p.includes('better-sqlite3/LICENSE'))).toBe(true);
    const unpacked = readdirSync(`${asarPath}.unpacked/node_modules/better-sqlite3/prebuilds`);
    expect(unpacked).toEqual(['win32-x64.node']);
    expect(readFileSync(join(docDir, 'README.md'), 'utf8')).toBe('# doc');

    const checked = await assertPackagedArtifacts({ appOutDir, platform: 'win32', arch: 'x64' });
    expect(checked.ok).toBe(true);
    expect(checked.asarFileCount).toBeGreaterThan(0);
    expect(typeof checked.unpackedFileCount).toBe('number');
    expect(checked.unpackedFileCount).toBe(checked.unpackedFiles.length);
    expect(checked.unpackedFiles).toContain('node_modules/better-sqlite3/prebuilds/win32-x64.node');
    // Removing a required retained resource must fail the assertion (negative).
    rmSync(join(docDir, 'README.md'));
    await expect(assertPackagedArtifacts({ appOutDir, platform: 'win32', arch: 'x64' })).rejects.toThrow(/README\.md/);
  });
});
