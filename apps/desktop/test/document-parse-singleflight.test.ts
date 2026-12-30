import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const childProcessMock = vi.hoisted(() => ({ spawn: vi.fn() }));
const checksumMock = vi.hoisted(() => ({
  calls: 0,
  failNext: false,
}));

vi.mock('node:child_process', () => ({
  default: { spawn: childProcessMock.spawn },
  spawn: childProcessMock.spawn,
}));

vi.mock('../scripts/document-parse-checksum.mjs', () => ({
  verifyArchiveChecksum: vi.fn(async () => {
    checksumMock.calls += 1;
    if (checksumMock.failNext) {
      checksumMock.failNext = false;
      throw new Error('document-parse checksum mismatch: injected');
    }
    return 'ok';
  }),
}));

import {
  DOCUMENT_PARSE_ARCHIVE_NAME,
  DOCUMENT_PARSE_NOT_READY,
  documentParseArchivePath,
  ensureDocumentParse,
  needsDocumentParse,
  resolveDocumentParsePaths,
  resolveResourcesPath,
} from '../electron/main/document-parse-layout.js';
import {
  defaultModulesCatalogPath,
  downloadDocumentParseModule,
  importDocumentParseModule,
  listDocumentParseModules,
  loadModulesCatalog,
} from '../electron/main/document-parse-modules.js';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makePackagedResources(): { resources: string; archive: string; checksums: string; catalog: string } {
  const resources = tempDir('sparkii-dp-resources-');
  const root = join(resources, 'runtime', 'document-parse');
  mkdirSync(join(root, 'licenses'), { recursive: true });
  const archive = join(root, DOCUMENT_PARSE_ARCHIVE_NAME);
  writeFileSync(archive, 'sfx-fixture');
  const checksums = join(root, 'checksums.json');
  writeFileSync(checksums, JSON.stringify({
    archive: createHash('sha256').update(readFileSync(archive)).digest('hex'),
  }));
  const catalog = join(root, 'modules.json');
  writeFileSync(catalog, JSON.stringify({
    modules: [
      { id: 'baseline', label: '基础解析', bundled: true },
      { id: 'seal', label: '印章', minBytes: 1, target: 'optional/seal' },
      { id: 'formula', label: '公式', minBytes: 1, target: 'optional/formula' },
      { id: 'chart', label: '图表', minBytes: 1, target: 'optional/chart' },
    ],
  }));
  writeFileSync(join(root, 'README.md'), '# fixture\n');
  writeFileSync(join(root, 'licenses', 'NOTICE.txt'), 'notice\n');
  return { resources, archive, checksums, catalog };
}

function stubExtract(succeed = true): void {
  childProcessMock.spawn.mockImplementation((_archive: string, args: string[]) => {
    const dest = (args.find((a) => a.startsWith('-o')) ?? '-o').slice(2);
    mkdirSync(join(dest, 'bin'), { recursive: true });
    mkdirSync(join(dest, 'models', 'baseline'), { recursive: true });
    writeFileSync(join(dest, 'bin', 'sparkii-document-parse.exe'), 'exe');
    if (succeed) writeFileSync(join(dest, 'models', 'baseline', 'READY'), 'ok');
    const child = new EventEmitter();
    setImmediate(() => child.emit('close', succeed ? 0 : 1));
    return child;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  checksumMock.calls = 0;
  checksumMock.failNext = false;
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('resolveResourcesPath', () => {
  it('prefers explicit argument, then SPARKII_RESOURCES_PATH, then process.resourcesPath', () => {
    expect(resolveResourcesPath({ SPARKII_RESOURCES_PATH: 'C:/env-res' }, 'C:/explicit')).toBe('C:/explicit');
    expect(resolveResourcesPath({ SPARKII_RESOURCES_PATH: 'C:/env-res' })).toBe('C:/env-res');
    expect(resolveResourcesPath({})).toBe((process as { resourcesPath?: string }).resourcesPath);
  });
});

describe('ensureDocumentParse single-flight (V2-B3)', () => {
  it('shares one checksum + extraction between concurrent calls and becomes ready', async () => {
    const runtimeRoot = tempDir('sparkii-dp-runtime-');
    const resources = makePackagedResources();
    stubExtract(true);
    const env = { SPARKII_RUNTIME_ROOT: runtimeRoot };
    expect(documentParseArchivePath(env, resources.resources)).toBe(resources.archive);
    expect(needsDocumentParse(env)).toBe(true);
    await Promise.all([
      ensureDocumentParse(env, { resourcesPath: resources.resources }),
      ensureDocumentParse(env, { resourcesPath: resources.resources }),
    ]);
    expect(checksumMock.calls).toBe(1);
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
    expect(childProcessMock.spawn).toHaveBeenCalledWith(
      resources.archive,
      [`-o${join(runtimeRoot, 'document-parse')}`, '-y'],
      expect.objectContaining({ windowsHide: true }),
    );
    expect(needsDocumentParse(env)).toBe(false);
    expect(existsSync(resolveDocumentParsePaths(env).ready)).toBe(true);
    // Already-ready short-circuits with zero extra checksum/extract.
    await ensureDocumentParse(env, { resourcesPath: resources.resources });
    expect(checksumMock.calls).toBe(1);
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
  });

  it('clears the rejected single-flight entry and retries successfully on the next call', async () => {
    const runtimeRoot = tempDir('sparkii-dp-runtime-');
    const resources = makePackagedResources();
    const env = { SPARKII_RUNTIME_ROOT: runtimeRoot };

    checksumMock.failNext = true;
    await expect(ensureDocumentParse(env, { resourcesPath: resources.resources }))
      .rejects.toThrow(/checksum mismatch/);
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
    expect(needsDocumentParse(env)).toBe(true);

    stubExtract(true);
    await ensureDocumentParse(env, { resourcesPath: resources.resources });
    expect(checksumMock.calls).toBe(2);
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
    expect(needsDocumentParse(env)).toBe(false);
  });

  it('clears the rejected entry after an extraction failure and does not write READY', async () => {
    const runtimeRoot = tempDir('sparkii-dp-runtime-');
    const resources = makePackagedResources();
    const env = { SPARKII_RUNTIME_ROOT: runtimeRoot };

    stubExtract(false);
    await expect(ensureDocumentParse(env, { resourcesPath: resources.resources }))
      .rejects.toThrow(/extraction failed/);
    expect(needsDocumentParse(env)).toBe(true);
    expect(existsSync(resolveDocumentParsePaths(env).ready)).toBe(false);

    stubExtract(true);
    await ensureDocumentParse(env, { resourcesPath: resources.resources });
    expect(needsDocumentParse(env)).toBe(false);
  });
});

describe('packaged document-parse resources + module catalog (V3-B1/V4-B1)', () => {
  it('uses packaged resources for archive/checksums/catalog without repo override', async () => {
    const runtimeRoot = tempDir('sparkii-dp-runtime-');
    const resources = makePackagedResources();
    const env = {
      SPARKII_RUNTIME_ROOT: runtimeRoot,
      SPARKII_RESOURCES_PATH: resources.resources,
    };
    expect(documentParseArchivePath(env)).toBe(resources.archive);
    expect(defaultModulesCatalogPath(resources.resources)).toBe(resources.catalog);
    const catalog = await loadModulesCatalog({ resourcesPath: resources.resources });
    expect(catalog.map((m) => m.id)).toEqual(['baseline', 'seal', 'formula', 'chart']);
  });

  it('lists modules from packaged catalog without reporting unextracted optional models as installed or writing models', async () => {
    const modelsDir = join(tempDir('sparkii-dp-models-missing-'), 'models');
    const resources = makePackagedResources();
    const modules = await listDocumentParseModules({
      resourcesPath: resources.resources,
      modelsDir,
    });
    expect(modules.map((m) => m.id)).toEqual(['baseline', 'seal', 'formula', 'chart']);
    expect(modules[0]).toMatchObject({ id: 'baseline', bundled: true, installed: true, canDownload: false });
    expect(modules.slice(1).every((m) => m.installed === false && m.canDownload === false)).toBe(true);
    expect(existsSync(modelsDir)).toBe(false);
  });

  it('returns an empty catalog for a missing modules.json without throwing', async () => {
    const missing = join(tempDir('sparkii-dp-missing-catalog-'), 'modules.json');
    await expect(loadModulesCatalog({ catalogPath: missing })).resolves.toEqual([]);
  });

  it('refuses download/import writes before models are ready (no optional write)', async () => {
    const runtimeRoot = tempDir('sparkii-dp-runtime-');
    vi.stubEnv('SPARKII_RUNTIME_ROOT', runtimeRoot);
    vi.stubEnv('SPARKII_DOCUMENT_PARSE_ARCHIVE', join(runtimeRoot, 'missing.7z.exe'));
    vi.stubEnv('SPARKII_RESOURCES_PATH', join(runtimeRoot, 'missing-resources'));
    const catalog = [
      { id: 'seal', label: '印章', url: 'https://paddleocr.bj.bcebos.com/seal.bin', sha256: 'a'.repeat(64), minBytes: 1, target: 'optional/seal' },
    ];
    await expect(downloadDocumentParseModule('seal', { catalog })).rejects.toThrow(DOCUMENT_PARSE_NOT_READY);
    const importFile = join(tempDir('sparkii-dp-import-'), 'seal.bin');
    writeFileSync(importFile, 'seal-payload');
    await expect(importDocumentParseModule(importFile, { catalog })).rejects.toThrow(DOCUMENT_PARSE_NOT_READY);
    expect(existsSync(join(runtimeRoot, 'document-parse', 'models'))).toBe(false);
  });
});
