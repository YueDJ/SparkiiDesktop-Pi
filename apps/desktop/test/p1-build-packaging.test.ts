// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as esbuildBuild } from 'esbuild';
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
const repoRoot = resolve(desktopRoot, '..', '..');
const distDir = join(desktopRoot, 'dist-electron');
const fixturesRoot = join(desktopRoot, 'test', 'fixtures');
const DOCX_FIXTURES = {
  native: join(fixturesRoot, 'native.docx'),
  table: join(fixturesRoot, 'contract-review', 'spike', 'docx', '01-table-merged.docx'),
  golden: join(fixturesRoot, 'contract-review', 'golden', 'golden-procurement-01', 'contract.docx'),
} as const;
const XLSX_FIXTURE = join(fixturesRoot, 'doc-parse-381', 'sample.xlsx');
const FORBIDDEN_ERROR_PATTERNS = [
  /Cannot read properties of undefined/i,
  /XLSX\.read is not a function/i,
  /imgElement/i,
] as const;

type MetaOutput = {
  bytes: number;
  inputs: Record<string, unknown>;
  imports: Array<{ path: string; kind: string; external?: boolean }>;
  exports?: string[];
  entryPoint?: string;
};
type BuildMeta = { outputs: Record<string, MetaOutput> };

function readDistMeta(): BuildMeta {
  return JSON.parse(readFileSync(join(distDir, 'meta.json'), 'utf8')) as BuildMeta;
}
function normalized(p: string): string {
  return p.replace(/\\/g, '/');
}
function outputHasInput(out: MetaOutput, suffix: string): boolean {
  return Object.keys(out.inputs).some((p) => normalized(p).endsWith(suffix));
}
function findOutputByInput(meta: BuildMeta, suffix: string): string {
  const hit = Object.entries(meta.outputs).find(([file, out]) =>
    file.startsWith('dist-electron/main/') && outputHasInput(out, suffix));
  if (!hit) throw new Error(`no main output for input suffix ${suffix}`);
  return hit[0];
}
function errorTextOf(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}\n${err.stack ?? ''}`;
  return String(err);
}
function expectNoLegacyParseError(label: string, err: unknown): void {
  const text = errorTextOf(err);
  for (const pattern of FORBIDDEN_ERROR_PATTERNS) {
    expect(text, `${label} 报错不得是旧 default-only 互操作错误（${pattern}）：${text}`).not.toMatch(pattern);
  }
}
/**
 * Baseline main-bundle (all outputs) default-only CJS chunks.
 * Any new entry must be registered; document-parse entries are behaviour-verified
 * by tracks B/C, while baseline-existing entries are recorded here to catch NEW
 * default-only CJS regressions (their existing P1 interop risk is tracked separately).
 */
const DEFAULT_ONLY_CJS_ALLOWLIST = [
  { key: 'mammoth', suffix: '/node_modules/mammoth/lib/index.js', verified: 'document-parse track B/C' },
  { key: 'xlsx', suffix: '/node_modules/xlsx/xlsx.js', verified: 'document-parse track B/C' },
  { key: 'highlight.js', suffix: '/node_modules/highlight.js/lib/index.js', verified: 'baseline existing - side-effect dynamic import only, P1 risk tracked' },
  { key: '@silvia-odwyer/photon-node', suffix: '/node_modules/@silvia-odwyer/photon-node/photon_rs.js', verified: 'baseline existing - NOT W0 introduced, P1 risk tracked' },
  { key: 'https-proxy-agent', suffix: '/node_modules/https-proxy-agent/dist/index.js', verified: 'baseline existing - NOT W0 introduced, P1 risk tracked' },
] as const;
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
    const diagnosticsWorker = join(distDir, 'main', 'diagnostics-worker.js');
    expect(existsSync(mainEntry)).toBe(true);
    expect(existsSync(diagnosticsWorker), 'diagnostics-worker.js must be emitted beside index.js').toBe(true);
    const workerSource = readFileSync(diagnosticsWorker, 'utf8');
    expect(workerSource).toContain('better-sqlite3');
    expect(workerSource).toContain('jszip');
    expect(workerSource).toContain('parentPort');
    expect(workerSource).not.toContain('document-parse-probe');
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
    expect(shouldPrunePackagedPath('dist-electron/main/diagnostics-worker.js', { platform: 'win32', arch: 'x64' })).toBe(false);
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

// ─────────────────────────────────────────────────────────────────────────────
// item 381 (W0-A): bundled document-parse interop regression gates.
// Track B = test-only probe entry built with the same esbuild splitting config
// as build-main into a temp outdir (never dist-electron/app.asar).
// Track C = direct import of the real dist-electron CJS/ESM chunks + metafile
// default-only CJS guardrail + source negative assertions.
// ─────────────────────────────────────────────────────────────────────────────

interface ProbeScenarioResult {
  ok: boolean;
  value?: any;
  error?: string;
}
type ProbeResults = Record<string, ProbeScenarioResult>;

interface ProbeBuild {
  probeDir: string;
  probeMeta: BuildMeta;
  probeEntryFile: string;
  results: ProbeResults;
}

const BUILTIN_CONFIG_SUMMARY = {
  source: 'builtin',
  configVersion: null,
  checklistLabel: '通用内置清单',
  company: {},
  role: { defaultOurRole: 'party_b' },
  businessLines: [],
  template: null,
};

const PROBE_RUNNER_SOURCE = `import { readFileSync } from 'node:fs';
import * as probe from './probe.js';
const args = JSON.parse(process.argv[2]);
const out = {};
const deps = {
  needsDocumentParse: () => false,
  diskFreeBytes: async () => 10 * 1024 ** 3,
  log: () => undefined,
  enqueueParse: async () => { throw new Error('native docx/xlsx path must not enqueue OCR'); },
};
async function run(name, fn) {
  try { out[name] = { ok: true, value: await fn() }; }
  catch (err) { out[name] = { ok: false, error: (err && (err.name + ': ' + err.message + '\\n' + (err.stack || ''))) || String(err) }; }
}
await run('docxStructures', async () => {
  const res = {};
  for (const [label, p] of Object.entries(args.docx)) {
    const parsed = await probe.parseDocxWithStructure(readFileSync(p));
    res[label] = {
      textLength: parsed.text.length,
      blocks: parsed.structure.blocks.length,
      tables: (parsed.structure.tables ?? []).length,
    };
  }
  return res;
});
await run('nativeMarkdown', async () => ({
  docx: await probe.docxToMarkdown(readFileSync(args.docx.native)),
  xlsx: await probe.xlsxToMarkdown(args.xlsx),
}));
await run('parseDocuments', async () => {
  const xlsx = await probe.parseDocument(args.xlsx);
  const docxWith = await probe.parseDocument(args.docx.table, { includeStructure: true });
  const docxPlain = await probe.parseDocument(args.docx.native);
  return {
    xlsx: { kind: xlsx.kind, text: xlsx.text },
    docxWith: { kind: docxWith.kind, textLength: docxWith.text.length, blocks: docxWith.structure?.blocks?.length ?? 0 },
    docxPlain: { kind: docxPlain.kind, textLength: docxPlain.text.trim().length },
  };
});
await run('documentRead', async () => {
  const ctx = { profileId: 'contract-review', sessionId: 's', supportsVision: false };
  const d = await probe.executeDocumentRead({ documents: [args.docx.table], includeStructure: true }, ctx, deps);
  const x = await probe.executeDocumentRead({ documents: [args.xlsx] }, ctx, deps);
  return {
    docx: { ok: d.ok, blocks: d.data?.structure?.blocks?.length ?? 0, error: d.error ?? null },
    xlsx: { ok: x.ok, text: String(x.data?.text ?? ''), error: x.error ?? null },
  };
});
await run('preflightAndRebuild', async () => {
  const parsed = await probe.parseDocxWithStructure(readFileSync(args.docx.golden));
  const pre = probe.runContractPreflight({ structure: parsed.structure, fileName: 'contract.docx', configSummary: args.builtin });
  const rebuilt = await probe.rebuildContractStructure({ documentPath: args.docx.table, sessionId: 's', deps });
  return {
    preflight: { contractType: pre.contractType, businessLines: pre.businessLines, myRole: pre.myRole },
    rebuilt: rebuilt ? { blocks: rebuilt.blocks.length, text: rebuilt.text } : null,
  };
});
process.stdout.write('\\n__PROBE_JSON__' + JSON.stringify(out));
`;

async function buildProbeAndRun(): Promise<ProbeBuild> {
  const probeDir = tempDir('sparkii-parse-probe-');
  const result = await esbuildBuild({
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['electron', 'better-sqlite3', 'pdfjs-dist'],
    banner: {
      js: "import { createRequire as nodeCreateRequire } from 'module'; const require = nodeCreateRequire(import.meta.url);",
    },
    define: {
      __SPARKII_UPDATE_URL__: JSON.stringify(''),
      __SPARKII_RELEASE_PUBLIC_KEYS__: JSON.stringify(''),
    },
    absWorkingDir: desktopRoot,
    entryPoints: ['electron/main/document-parse-probe.ts'],
    outdir: probeDir,
    entryNames: 'probe',
    chunkNames: 'chunks/[name]-[hash]',
    splitting: true,
    metafile: true,
    logLevel: 'silent',
  });
  // temp outdir lives outside apps/desktop (default type=commonjs); force ESM.
  writeFileSync(join(probeDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  const probeEntryFile = join(probeDir, 'probe.js');
  expect(existsSync(probeEntryFile), 'probe entry must be emitted').toBe(true);
  // Run the probe in a real Node child process: Vite's module runner would rewrite the
  // probe's own relative `import('./chunks/...')` edges to /@fs temp paths.
  const runnerPath = join(probeDir, 'probe-runner.mjs');
  writeFileSync(runnerPath, PROBE_RUNNER_SOURCE, 'utf8');
  const payload = {
    docx: DOCX_FIXTURES,
    xlsx: XLSX_FIXTURE,
    builtin: BUILTIN_CONFIG_SUMMARY,
  };
  const stdout = execFileSync(process.execPath, [runnerPath, JSON.stringify(payload)], {
    cwd: probeDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  const marker = '\n__PROBE_JSON__';
  const at = stdout.lastIndexOf(marker);
  if (at < 0) throw new Error('probe runner produced no JSON marker: ' + stdout.slice(-2000));
  const results = JSON.parse(stdout.slice(at + marker.length)) as ProbeResults;
  return { probeDir, probeMeta: result.metafile as unknown as BuildMeta, probeEntryFile, results };
}

function probeScenario<T>(built: ProbeBuild, name: string): T {
  const scenario = built.results[name];
  expect(scenario, 'probe scenario ' + name).toBeTruthy();
  if (!scenario!.ok) {
    expectNoLegacyParseError(name, new Error(scenario!.error ?? 'unknown probe error'));
    expect(scenario!.ok, name + ' failed: ' + scenario!.error).toBe(true);
  }
  return scenario!.value as T;
}

describe('item 381 track B: bundled probe (same esbuild splitting config) exercises real consumers', () => {
  let built: ProbeBuild;

  beforeAll(async () => {
    built = await buildProbeAndRun();
  }, 180_000);

  it('probe output stays out of dist-electron and still splits default-only mammoth/xlsx CJS chunks', () => {
    const meta = readDistMeta();
    expect(existsSync(join(distDir, 'main', 'probe.js'))).toBe(false);
    expect(existsSync(join(distDir, 'main', 'document-parse-probe.js'))).toBe(false);
    expect(Object.keys(meta.outputs).some((file) => file.includes('document-parse-probe'))).toBe(false);
    for (const out of Object.values(meta.outputs)) {
      for (const input of Object.keys(out.inputs)) {
        expect(normalized(input)).not.toMatch(/document-parse-probe/);
      }
    }

    const probeOutputs = Object.entries(built.probeMeta.outputs);
    const entry = probeOutputs.find(([, out]) => normalized(out.entryPoint ?? '').endsWith('electron/main/document-parse-probe.ts'));
    expect(entry, 'probe entryPoint present in probe metafile').toBeTruthy();
    const [entryFile, entryMeta] = entry!;
    const entryPath = normalized(entryFile).startsWith('/') || /^[A-Za-z]:\//.test(normalized(entryFile))
      ? entryFile
      : join(desktopRoot, entryFile);

    for (const suffix of ['/node_modules/mammoth/lib/index.js', '/node_modules/xlsx/xlsx.js']) {
      const hit = probeOutputs.find(([file, out]) =>
        file.includes('/chunks/') && outputHasInput(out, suffix));
      expect(hit, 'probe chunks keep real CJS chunk for ' + suffix + ' (not inlined)').toBeTruthy();
      const [chunkFile, chunkMeta] = hit!;
      expect(chunkMeta.exports).toEqual(['default']);
      const chunkSource = readFileSync(
        normalized(chunkFile).startsWith('/') || /^[A-Za-z]:\//.test(normalized(chunkFile))
          ? chunkFile
          : join(desktopRoot, chunkFile),
        'utf8',
      );
      expect(chunkSource, chunkFile).toMatch(/export default require_[A-Za-z0-9_]+\(\);/);
      const chunkBase = normalized(chunkFile).slice(normalized(chunkFile).lastIndexOf('/') + 1);
      expect(entryMeta.imports.some((imp) =>
        imp.kind === 'dynamic-import' && normalized(imp.path).endsWith('/' + chunkBase)), 'entry dynamic-import -> ' + chunkBase).toBe(true);
      expect(existsSync(entryPath)).toBe(true);
    }
  }, 60_000);

  it('381-2 docx → structure parses real docx fixtures (tables preserved) without legacy default-interop errors', () => {
    const structures = probeScenario<Record<string, { textLength: number; blocks: number; tables: number }>>(built, 'docxStructures');
    for (const label of Object.keys(DOCX_FIXTURES)) {
      expect(structures[label]?.textLength, label).toBeGreaterThan(0);
      expect(structures[label]?.blocks, label).toBeGreaterThan(0);
    }
    expect(structures.table?.tables, 'merged-table fixture must produce tables').toBeGreaterThan(0);
  });

  it('381-3 native-markdown: docxToMarkdown non-empty; xlsxToMarkdown renders Chinese headers/GFM tables', () => {
    const md = probeScenario<{ docx: string; xlsx: string }>(built, 'nativeMarkdown');
    expect(md.docx.trim().length).toBeGreaterThan(0);
    expect(md.xlsx).toContain('## 报价表');
    expect(md.xlsx).toContain('## 评分表');
    expect(md.xlsx).toContain('| 品名 | 数量 | 单价（元） | 备注 |');
    expect(md.xlsx).toContain('应用服务器');
    expect(md.xlsx).toContain('| --- |');
  });

  it('381-4 document/index: parseDocument handles xlsx table import and docx with/without structure', () => {
    const parsed = probeScenario<{
      xlsx: { kind: string; text: string };
      docxWith: { kind: string; textLength: number; blocks: number };
      docxPlain: { kind: string; textLength: number };
    }>(built, 'parseDocuments');
    expect(parsed.xlsx.kind).toBe('xlsx');
    expect(parsed.xlsx.text).toContain('报价表');
    expect(parsed.xlsx.text).toContain('应用服务器');
    expect(parsed.xlsx.text).toContain('| --- |');
    expect(parsed.docxWith.kind).toBe('docx');
    expect(parsed.docxWith.blocks).toBeGreaterThan(0);
    expect(parsed.docxWith.textLength).toBeGreaterThan(0);
    expect(parsed.docxPlain.kind).toBe('docx');
    expect(parsed.docxPlain.textLength).toBeGreaterThan(0);
  });

  it('381-5 executeDocumentRead preview chain returns structure/text without DOCUMENT_PARSE_FAILED', () => {
    const read = probeScenario<{
      docx: { ok: boolean; blocks: number; error: { code?: string; message?: string } | null };
      xlsx: { ok: boolean; text: string; error: { code?: string; message?: string } | null };
    }>(built, 'documentRead');
    expect(read.docx.ok, JSON.stringify(read.docx.error)).toBe(true);
    expect(read.docx.blocks).toBeGreaterThan(0);
    expect(String(read.docx.error?.message ?? '')).not.toMatch(FORBIDDEN_ERROR_PATTERNS[0]!);
    expect(String(read.docx.error?.message ?? '')).not.toMatch(FORBIDDEN_ERROR_PATTERNS[1]!);
    expect(read.xlsx.ok, JSON.stringify(read.xlsx.error)).toBe(true);
    expect(read.xlsx.text).toContain('报价表');
    expect(read.xlsx.text).toContain('应用服务器');
    expect(read.xlsx.text).toContain('| --- |');
    expect(String(read.xlsx.error?.message ?? '')).not.toMatch(FORBIDDEN_ERROR_PATTERNS[1]!);
  });

  it('381-6 contract preflight + historical structure rebuild work through bundled consumers', () => {
    const out = probeScenario<{
      preflight: { contractType: string; businessLines: string[]; myRole: string };
      rebuilt: { blocks: number; text: string } | null;
    }>(built, 'preflightAndRebuild');
    expect(typeof out.preflight.contractType).toBe('string');
    expect(Array.isArray(out.preflight.businessLines)).toBe(true);
    expect(typeof out.preflight.myRole).toBe('string');
    expect(out.rebuilt, 'historical rebuild must return non-empty structure').toBeTruthy();
    expect(out.rebuilt!.blocks).toBeGreaterThan(0);
  });
});

describe('item 381 track C: real dist-electron chunks + metafile CJS guardrail + source assertions', () => {
  it('381-1 real mammoth/xlsx CJS chunks expose APIs through default unwrap; docx ESM chunk keeps named exports', async () => {
    const meta = readDistMeta();
    const mammothFile = findOutputByInput(meta, '/node_modules/mammoth/lib/index.js');
    const xlsxFile = findOutputByInput(meta, '/node_modules/xlsx/xlsx.js');
    const docxFile = Object.entries(meta.outputs).find(([file, out]) =>
      file.startsWith('dist-electron/main/chunks/')
      && (out.exports ?? []).includes('Document')
      && (out.exports ?? []).includes('Packer'))?.[0];
    expect(docxFile, 'docx ESM chunk with named Document/Packer exports').toBeTruthy();
    for (const file of [mammothFile, xlsxFile, docxFile!]) {
      expect(file, `${file} must be a chunk`).toContain('/chunks/');
      expect(existsSync(join(desktopRoot, file)), `${file} exists`).toBe(true);
    }
    expect(meta.outputs[mammothFile]!.exports).toEqual(['default']);
    expect(meta.outputs[xlsxFile]!.exports).toEqual(['default']);

    const mammothNs = await import(/* @vite-ignore */ pathToFileURL(join(desktopRoot, mammothFile)).href) as any;
    const mammoth = mammothNs.default ?? mammothNs;
    expect(typeof mammoth.convertToHtml).toBe('function');
    expect(typeof mammoth.extractRawText).toBe('function');
    expect(typeof mammoth.images?.imgElement).toBe('function');
    if (mammothNs.images === undefined) {
      // Baseline default-only shape: old consumer namespace would be broken; probe success proves unwrap.
      expect(typeof mammothNs.default?.images?.imgElement).toBe('function');
      expect(typeof mammothNs.convertToHtml).toBe('undefined');
    }

    const xlsxNs = await import(/* @vite-ignore */ pathToFileURL(join(desktopRoot, xlsxFile)).href) as any;
    const xlsx = xlsxNs.default ?? xlsxNs;
    expect(typeof xlsx.read).toBe('function');
    expect(typeof xlsx.utils?.aoa_to_sheet).toBe('function');
    if (xlsxNs.read === undefined) {
      expect(typeof xlsxNs.default?.read).toBe('function');
    }

    const docxNs = await import(/* @vite-ignore */ pathToFileURL(join(desktopRoot, docxFile!)).href) as any;
    const docx = docxNs.Document ? docxNs : (docxNs.default ?? docxNs);
    expect(['function', 'object']).toContain(typeof docx.Document);
    expect(docx.Packer).toBeTruthy();
    expect(docx.Paragraph).toBeTruthy();
    expect(docx.TextRun).toBeTruthy();
    expect((meta.outputs[docxFile!]!.exports ?? []).length, 'docx ESM chunk keeps named exports').toBeGreaterThan(1);
  }, 60_000);

  it('381-7 full metafile guardrail: every referenced default-only CJS output is registered; probe never packages', () => {
    const meta = readDistMeta();
    const defaultOnly: string[] = [];
    for (const [file, out] of Object.entries(meta.outputs)) {
      if (!file.startsWith('dist-electron/main/')) continue;
      if ((out.exports ?? []).length !== 1 || out.exports![0] !== 'default') continue;
      const source = readFileSync(join(desktopRoot, file), 'utf8');
      if (/export default require_[A-Za-z0-9_]+\(\);/.test(source)) defaultOnly.push(file);
    }
    expect(defaultOnly.length).toBeGreaterThanOrEqual(2);

    const referenced = new Set<string>();
    for (const [file, out] of Object.entries(meta.outputs)) {
      if (!file.startsWith('dist-electron/main/')) continue;
      for (const imp of out.imports) {
        if (imp.path) referenced.add(normalized(imp.path));
      }
    }
    const matchedKeys: string[] = [];
    for (const file of defaultOnly) {
      const out = meta.outputs[file]!;
      const match = DEFAULT_ONLY_CJS_ALLOWLIST.find((entry) => outputHasInput(out, entry.suffix));
      expect(match, `unregistered default-only CJS chunk ${file} inputs=${Object.keys(out.inputs).join(',')}`).toBeTruthy();
      matchedKeys.push(match!.key);
      expect(referenced.has(normalized(file)), `default-only chunk ${file} must be referenced by an output`).toBe(true);
    }
    expect(matchedKeys).toContain('mammoth');
    expect(matchedKeys).toContain('xlsx');
    // All allowlist entries are either actively present or explicitly removed in a future bundle change;
    // unregistered new default-only CJS chunks fail above.
    expect(new Set(matchedKeys).size).toBe(matchedKeys.length);

    const docxNamed = Object.entries(meta.outputs).filter(([file, out]) =>
      file.startsWith('dist-electron/main/chunks/')
      && (out.exports ?? []).includes('Document')
      && (out.exports ?? []).includes('Packer')).map(([file]) => file);
    expect(docxNamed.length).toBeGreaterThan(0);
    for (const file of docxNamed) expect(defaultOnly).not.toContain(file);

    // test-only probe must never appear in dist-electron/meta or source-to-output inputs
    expect(existsSync(join(distDir, 'main', 'document-parse-probe.js'))).toBe(false);
    expect(existsSync(join(distDir, 'main', 'probe.js'))).toBe(false);
    expect(Object.keys(meta.outputs).some((file) => file.includes('document-parse-probe'))).toBe(false);
    for (const out of Object.values(meta.outputs)) {
      for (const input of Object.keys(out.inputs)) {
        expect(normalized(input)).not.toMatch(/document-parse-probe/);
      }
    }
  });

  it('381-7 source negative assertions: 4 mammoth/xlsx sites use unwrapCjsDefaultExport; main dynamic externals remain listed', () => {
    const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8');
    const files = {
      structure: read('packages/connectors/src/document/structure.ts'),
      native: read('packages/connectors/src/document/native-markdown.ts'),
      index: read('packages/connectors/src/document/index.ts'),
    };
    const count = (text: string, needle: string) => text.split(needle).length - 1;
    expect(count(files.structure, "unwrapCjsDefaultExport(await import('mammoth'))")).toBe(1);
    expect(count(files.structure, "await import('mammoth')")).toBe(1);
    expect(count(files.native, "unwrapCjsDefaultExport(await import('mammoth'))")).toBe(1);
    expect(count(files.native, "await import('mammoth')")).toBe(1);
    expect(count(files.native, "unwrapCjsDefaultExport(await import('xlsx'))")).toBe(1);
    expect(count(files.native, "await import('xlsx')")).toBe(1);
    expect(count(files.index, "unwrapCjsDefaultExport(await import('xlsx'))")).toBe(1);
    expect(count(files.index, "await import('xlsx')")).toBe(1);

    // Scan awaited external dynamic imports in main-reachable sources with the same rationale as §3.4.2.
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      if (!existsSync(dir)) return out;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'dist-electron') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
      }
      return out;
    };
    const packageDirs = readdirSync(join(repoRoot, 'packages'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(repoRoot, 'packages', entry.name, 'src'));
    const sourceFiles = [...walk(join(desktopRoot, 'electron')), ...packageDirs.flatMap((dir) => walk(dir))];
    const externals = new Set<string>();
    const callSites: Array<{ file: string; line: number; spec: string; text: string }> = [];
    const awaitImportRe = /await\s+import\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (const file of sourceFiles) {
      const source = readFileSync(file, 'utf8');
      let match: RegExpExecArray | null;
      while ((match = awaitImportRe.exec(source))) {
        const spec = match[1]!;
        if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@sparkii/') || spec.startsWith('node:')) continue;
        const lineStart = source.lastIndexOf('\n', match.index) + 1;
        const lineEndRaw = source.indexOf('\n', match.index);
        const lineEnd = lineEndRaw === -1 ? source.length : lineEndRaw;
        const line = source.slice(lineStart, lineEnd);
        const lineNo = source.slice(0, match.index).split('\n').length;
        externals.add(spec);
        callSites.push({ file, line: lineNo, spec, text: line });
      }
    }
    expect([...externals].sort()).toEqual([
      'docx',
      'mammoth',
      'pdfjs-dist/legacy/build/pdf.mjs',
      'xlsx',
    ]);
    for (const site of callSites) {
      if (site.spec === 'mammoth' || site.spec === 'xlsx') {
        expect(site.text, `${site.file}:${site.line} must unwrap CJS default export`).toContain('unwrapCjsDefaultExport(');
        expect(site.text, `${site.file}:${site.line} must not access CJS namespace directly`).toMatch(/unwrapCjsDefaultExport\(await import\('(?:mammoth|xlsx)'\)\)/);
      }
    }
    expect(callSites.filter((site) => site.spec === 'mammoth')).toHaveLength(2);
    expect(callSites.filter((site) => site.spec === 'xlsx')).toHaveLength(2);
  });
});
