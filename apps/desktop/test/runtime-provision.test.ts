import { readIpcSource } from './ipc-source-helper.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensurePortableGit,
  ensureRuntime,
  ensureSearchTools,
  getCachedRuntimeVerification,
  verifyRuntime,
} from '../electron/main/runtime-provision.js';

const childProcessMock = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('node:child_process', () => ({
  default: { spawn: childProcessMock.spawn },
  spawn: childProcessMock.spawn,
}));

function provision(root: string): void {
  const portableGit = join(root, 'portable-git');
  mkdirSync(join(portableGit, 'bin'), { recursive: true });
  mkdirSync(join(portableGit, 'cmd'), { recursive: true });
  writeFileSync(join(portableGit, 'bin', 'bash.exe'), 'x');
  writeFileSync(join(portableGit, 'cmd', 'git.exe'), 'x');
}

function stubSpawnExit(code: number): void {
  childProcessMock.spawn.mockImplementation(() => {
    const child = new EventEmitter();
    setImmediate(() => child.emit('close', code));
    return child;
  });
}

describe('ensureRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('extracts the archive when the runtime is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    const archive = join(root, 'PortableGit.7z.exe');
    writeFileSync(archive, 'sfx');
    stubSpawnExit(0);

    await ensureRuntime({
      archivePath: archive,
      env: { SPARKII_RUNTIME_ROOT: root, SPARKII_DOCUMENT_PARSE_ARCHIVE: join(root, 'missing.7z.exe') },
    });

    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
    expect(childProcessMock.spawn).toHaveBeenCalledWith(
      archive,
      [`-o${join(root, 'portable-git')}`, '-y'],
      expect.objectContaining({ windowsHide: true }),
    );
  });

  it('skips extraction when the runtime is already provisioned', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    provision(root);

    await ensureRuntime({
      archivePath: join(root, 'PortableGit.7z.exe'),
      env: { SPARKII_RUNTIME_ROOT: root, SPARKII_DOCUMENT_PARSE_ARCHIVE: join(root, 'missing.7z.exe') },
    });

    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it('copies search tools from toolsDir when they are missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    const sourceToolsDir = join(root, 'source-tools');
    mkdirSync(sourceToolsDir, { recursive: true });
    writeFileSync(join(sourceToolsDir, 'fd.exe'), 'fd');
    writeFileSync(join(sourceToolsDir, 'rg.exe'), 'rg');

    await ensureRuntime({
      env: { SPARKII_RUNTIME_ROOT: root, SPARKII_DOCUMENT_PARSE_ARCHIVE: join(root, 'missing.7z.exe') },
      toolsDir: sourceToolsDir,
    });

    expect(existsSync(join(root, 'tools', 'fd.exe'))).toBe(true);
    expect(existsSync(join(root, 'tools', 'rg.exe'))).toBe(true);
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it('does not spawn a document-parse extract when that archive is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    provision(root);

    await ensureRuntime({
      env: { SPARKII_RUNTIME_ROOT: root, SPARKII_DOCUMENT_PARSE_ARCHIVE: join(root, 'missing.7z.exe') },
    });

    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it('does not extract document-parse by default even when the archive exists', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    provision(root);
    const archive = join(root, 'sparkii-document-parse.7z.exe');
    writeFileSync(archive, 'sfx');
    const checksums = join(root, 'checksums.json');
    writeFileSync(checksums, JSON.stringify({
      archive: createHash('sha256').update(readFileSync(archive)).digest('hex'),
    }));
    stubSpawnExit(0);

    await ensureRuntime({
      env: {
        SPARKII_RUNTIME_ROOT: root,
        SPARKII_DOCUMENT_PARSE_ARCHIVE: archive,
        SPARKII_DOCUMENT_PARSE_CHECKSUMS: checksums,
      },
    });

    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it('extracts document-parse when includeDocumentParse is explicitly true', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    provision(root);
    const archive = join(root, 'sparkii-document-parse.7z.exe');
    writeFileSync(archive, 'sfx');
    const checksums = join(root, 'checksums.json');
    writeFileSync(checksums, JSON.stringify({
      archive: createHash('sha256').update(readFileSync(archive)).digest('hex'),
    }));
    stubSpawnExit(0);

    await ensureRuntime({
      env: {
        SPARKII_RUNTIME_ROOT: root,
        SPARKII_DOCUMENT_PARSE_ARCHIVE: archive,
        SPARKII_DOCUMENT_PARSE_CHECKSUMS: checksums,
      },
      includeDocumentParse: true,
    });

    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
    expect(childProcessMock.spawn).toHaveBeenCalledWith(
      archive,
      [`-o${join(root, 'document-parse')}`, '-y'],
      expect.objectContaining({ windowsHide: true }),
    );
  });

  it('throws when toolsDir is present but missing a search tool', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    const sourceToolsDir = join(root, 'source-tools');
    mkdirSync(sourceToolsDir, { recursive: true });
    writeFileSync(join(sourceToolsDir, 'fd.exe'), 'fd');

    await expect(ensureRuntime({
      env: { SPARKII_RUNTIME_ROOT: root, SPARKII_DOCUMENT_PARSE_ARCHIVE: join(root, 'missing.7z.exe') },
      toolsDir: sourceToolsDir,
    })).rejects.toThrow('search tools missing');
  });
});

describe('background provisioning split', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('copies search tools independently and is single-flight per root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    const sourceToolsDir = join(root, 'source-tools');
    mkdirSync(sourceToolsDir, { recursive: true });
    writeFileSync(join(sourceToolsDir, 'fd.exe'), 'fd');
    writeFileSync(join(sourceToolsDir, 'rg.exe'), 'rg');
    const env = { SPARKII_RUNTIME_ROOT: root };
    await Promise.all([
      ensureSearchTools(env, sourceToolsDir),
      ensureSearchTools(env, sourceToolsDir),
    ]);
    expect(existsSync(join(root, 'tools', 'fd.exe'))).toBe(true);
    expect(existsSync(join(root, 'tools', 'rg.exe'))).toBe(true);
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it('ensurePortableGit is single-flight for concurrent callers and extracts only Portable Git', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    const archive = join(root, 'PortableGit.7z.exe');
    writeFileSync(archive, 'sfx');
    childProcessMock.spawn.mockImplementation(() => {
      const child = new EventEmitter();
      setTimeout(() => child.emit('close', 0), 20);
      return child;
    });
    const env = { SPARKII_RUNTIME_ROOT: root };
    await Promise.all([
      ensurePortableGit({ archivePath: archive, env }),
      ensurePortableGit({ archivePath: archive, env }),
    ]);
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
  });

  it('aborts the provisioning child on AbortSignal and allows a later retry', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    const archive = join(root, 'PortableGit.7z.exe');
    writeFileSync(archive, 'sfx');
    const child = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
    child.kill = vi.fn(() => true);
    childProcessMock.spawn.mockReturnValue(child);
    const controller = new AbortController();
    const pending = ensurePortableGit({
      archivePath: archive,
      env: { SPARKII_RUNTIME_ROOT: root },
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(child.kill).toHaveBeenCalled();
    childProcessMock.spawn.mockClear();
    stubSpawnExit(0);
    await ensurePortableGit({ archivePath: archive, env: { SPARKII_RUNTIME_ROOT: root } });
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
  });
});

describe('runtime verification cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the existing not-provisioned shape when runtime files are missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    const snapshot = getCachedRuntimeVerification({ SPARKII_RUNTIME_ROOT: root });
    expect(snapshot.ready).toBe(false);
    expect(snapshot.error).toBe('runtime not provisioned');
    expect(snapshot.root).toBe(root);
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it('returns a full RuntimeVerification-shaped pending snapshot without spawning', () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    const tools = join(root, 'tools');
    mkdirSync(tools, { recursive: true });
    writeFileSync(join(tools, 'fd.exe'), 'fd');
    provision(root);
    const env = { SPARKII_RUNTIME_ROOT: root };
    const snapshot = getCachedRuntimeVerification(env);
    expect(snapshot).toEqual({
      root,
      bashPath: join(root, 'portable-git', 'bin', 'bash.exe'),
      gitPath: join(root, 'portable-git', 'cmd', 'git.exe'),
      fdPath: join(root, 'tools', 'fd.exe'),
      rgPath: join(root, 'tools', 'rg.exe'),
      ready: false,
      bashVersion: null,
      gitVersion: null,
      fdReady: true,
      rgReady: false,
      fdVersion: null,
      rgVersion: null,
      error: 'runtime verify pending',
    });
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it('updates cache only after a real successful verifyRuntime', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    provision(root);
    childProcessMock.spawn.mockImplementation(() => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from('git version 2.47.1.windows.2'));
        child.emit('close', 0);
      });
      return child;
    });
    const env = { SPARKII_RUNTIME_ROOT: root };
    const verified = await verifyRuntime(env);
    expect(verified.ready).toBe(true);
    childProcessMock.spawn.mockClear();
    const cached = getCachedRuntimeVerification(env);
    expect(cached).toEqual(verified);
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });
});

describe('diagnostics runtime snapshot wiring', () => {
  it('diagnostics snapshot uses cached runtime verification instead of spawning verifyRuntime', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const snapshotPath = path.resolve(import.meta.dirname, '../electron/main/diagnostics/diagnostics-snapshot.ts');
    const source = fs.readFileSync(snapshotPath, 'utf8');
    expect(source).toContain('getCachedRuntimeVerification');
    expect(source).not.toContain('await verifyRuntime(');
    const ipc = readIpcSource();
    expect(ipc).not.toContain("'sparkii:diagnostics'");
    expect(ipc).not.toContain('runtime: await verifyRuntime(process.env)');
  });
});

describe('verifyRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports not ready when the runtime is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    const result = await verifyRuntime({ SPARKII_RUNTIME_ROOT: root });
    expect(result.ready).toBe(false);
    expect(result.error).toBe('runtime not provisioned');
  });

  it('probes bash and git versions through the bundled bash', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    provision(root);
    childProcessMock.spawn.mockImplementation(() => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from('git version 2.47.1.windows.2'));
        child.emit('close', 0);
      });
      return child;
    });

    const result = await verifyRuntime({ SPARKII_RUNTIME_ROOT: root });

    expect(result.ready).toBe(true);
    expect(result.bashVersion).toBe('git version 2.47.1.windows.2');
    expect(result.gitVersion).toBe('git version 2.47.1.windows.2');
  });

  it('probes fd and rg versions when search tools exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sparkii-rt-'));
    const toolsDir = join(root, 'tools');
    mkdirSync(toolsDir, { recursive: true });
    writeFileSync(join(toolsDir, 'fd.exe'), 'fd');
    writeFileSync(join(toolsDir, 'rg.exe'), 'rg');
    provision(root);
    childProcessMock.spawn.mockImplementation((command: string) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setImmediate(() => {
        child.stdout.emit('data', Buffer.from(command.includes('fd.exe') ? 'fd 10.5.0' : 'rg 15.2.0'));
        child.emit('close', 0);
      });
      return child;
    });

    const result = await verifyRuntime({ SPARKII_RUNTIME_ROOT: root });

    expect(result.ready).toBe(true);
    expect(result.fdReady).toBe(true);
    expect(result.rgReady).toBe(true);
    expect(result.fdVersion).toBe('fd 10.5.0');
    expect(result.rgVersion).toBe('rg 15.2.0');
  });
});
