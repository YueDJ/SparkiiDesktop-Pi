import {
  mkdir,
  mkdtemp,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { admitWorkspace, type WorkspacePathProbe } from '@sparkii/approval';
import {
  createWindowsPathProbe,
  windowsPathKey,
  windowsProtectedRoots,
  type WindowsPlatformOptions,
} from '../electron/main/security/windows-platform.js';

const baseOptions: WindowsPlatformOptions = {
  home: 'C:/Users/me',
  windowsDir: 'C:/Windows',
  programFiles: 'C:/Program Files',
  programFilesX86: 'C:/Program Files (x86)',
  programData: 'C:/ProgramData',
  appData: 'C:/Users/me/AppData/Roaming',
  localAppData: 'C:/Users/me/AppData/Local',
  dataDir: 'C:/Users/me/AppData/Roaming/Sparkii/data',
  volumes: ['C:/', 'D:/'],
  readReparsePointAttribute: async () => 0,
};

describe('windowsProtectedRoots', () => {
  it('marks system, program, app data, credentials, and Sparkii roots as closures', () => {
    const roots = windowsProtectedRoots(baseOptions);
    expect(roots).toEqual(expect.arrayContaining([
      { path: 'C:/Windows', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'system' },
      { path: 'C:/Program Files', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
      { path: 'C:/Program Files (x86)', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
      { path: 'C:/ProgramData', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'system' },
      { path: 'C:/Users/me/AppData/Roaming', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
      { path: 'C:/Users/me/AppData/Local', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
      { path: 'C:/Users/me/AppData/Roaming/Sparkii/data', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'app-data' },
      { path: 'C:/Users/me/.ssh', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'credentials' },
      { path: 'C:/Users/me/.aws', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'credentials' },
      { path: 'C:/Users/me', policy: 'boundary', riskClass: 'deny' },
      { path: 'C:/', policy: 'boundary', riskClass: 'deny' },
      { path: 'D:/', policy: 'boundary', riskClass: 'deny' },
    ]));
  });
});

describe('windowsProtectedRoots riskClass contract', () => {
  const opts = {
    home: 'C:/Users/me',
    windowsDir: 'C:/Windows',
    programFiles: 'C:/Program Files',
    programFilesX86: 'C:/Program Files (x86)',
    programData: 'C:/ProgramData',
    appData: 'C:/Users/me/AppData/Roaming',
    localAppData: 'C:/Users/me/AppData/Local',
    dataDir: 'C:/Users/me/AppData/Local/SparkiiDesktop/data',
    volumes: ['C:/'],
    installDirs: ['C:/Program Files/SparkiiDesktop'],
  };

  function probe(): WorkspacePathProbe {
    const key = (v: string) => v.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return {
      inspect: async (target) => ({
        displayPath: target,
        canonicalPath: target,
        identity: `object:${key(target)}`,
        nearestExistingAncestor: target,
        isDirectory: true,
        isReparsePoint: false,
        exists: true,
      }),
      isSameOrDescendant: async (root, target) => {
        const r = key(root);
        const t = key(target);
        return t === r || t.startsWith(`${r}/`);
      },
      isSameObject: async (left, right) => key(left) === key(right),
    };
  }

  it('tags every protected root with an explicit riskClass and category', () => {
    const roots = windowsProtectedRoots(opts);
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const exact = (path: string) => roots.find((root) => key(root.path) === key(path))!;
    const byPath = (fragment: string) =>
      roots.find((root) => root.path.toLowerCase().includes(fragment.toLowerCase()))!;
    expect(exact('C:/Users/me')).toMatchObject({ riskClass: 'deny', policy: 'boundary' });
    expect(exact('C:/')).toMatchObject({ riskClass: 'deny', policy: 'boundary' });
    expect(byPath('Users/me')).toMatchObject({ riskClass: 'deny', policy: 'boundary' });
    expect(byPath('Windows')).toMatchObject({ riskClass: 'high-risk', policy: 'closure', highRiskCategory: 'system' });
    expect(byPath('SparkiiDesktop/data')).toMatchObject({ riskClass: 'high-risk', policy: 'closure', highRiskCategory: 'app-data' });
    expect(byPath('.ssh')).toMatchObject({ riskClass: 'high-risk', policy: 'closure', highRiskCategory: 'credentials' });
    expect(byPath('Start Menu/Programs/Startup')).toMatchObject({ riskClass: 'high-risk', highRiskCategory: 'startup' });
    expect(byPath('Program Files/SparkiiDesktop')).toMatchObject({ riskClass: 'high-risk', highRiskCategory: 'app-data' });
  });

  it('places startup roots before the broader appData root so classification keeps startup category', () => {
    const roots = windowsProtectedRoots(opts);
    const key = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const startupIndex = roots.findIndex((root) => root.highRiskCategory === 'startup');
    const appDataIndex = roots.findIndex((root) => key(root.path) === key(opts.appData));
    expect(startupIndex).toBeGreaterThanOrEqual(0);
    expect(appDataIndex).toBeGreaterThanOrEqual(0);
    expect(startupIndex).toBeLessThan(appDataIndex);
  });

  it('still rejects a workspace admitted inside a high-risk root', async () => {
    const roots = windowsProtectedRoots(opts);
    const result = await admitWorkspace({
      target: 'C:/Users/me/AppData/Local/SparkiiDesktop/data/project',
      protectedRoots: roots,
      probe: probe(),
    });
    expect(result).toMatchObject({ ok: false, ruleId: 'workspace.closure-root' });
  });

  it('rejects an input root inside a high-risk root', async () => {
    const { createTaskGrant } = await import('../electron/main/security/task-grant-factory.js');
    await expect(createTaskGrant({
      sessionId: 's1', agentId: 'general', profileId: 'general', actorId: 'u1',
      unattended: false, planMode: 'execute', permissionMode: 'ask',
      workspacePath: 'C:/Users/me/Documents/Sparkii/workspaces/general/p1',
      scratchParent: 'C:/Users/me/AppData/Local/SparkiiDesktop/data/tasks',
      inputRoots: ['C:/Windows/win.ini'],
      protectedRoots: windowsProtectedRoots(opts),
      probe: probe(),
    })).rejects.toThrow(/closure root/i);
  });
});

describe('windowsPathKey', () => {
  it('normalizes case, separators, trailing separators, and extended drive prefixes', () => {
    expect(windowsPathKey('C:\\Work\\Project\\')).toBe('c:/work/project');
    expect(windowsPathKey('\\\\?\\C:\\Work\\Project')).toBe('c:/work/project');
    expect(windowsPathKey('\\\\?\\UNC\\server\\share\\folder')).toBe('//server/share/folder');
    expect(windowsPathKey('C:\\')).toBe('c:/');
  });
});

describe.skipIf(process.platform !== 'win32')('createWindowsPathProbe', () => {
  it('canonicalizes existing objects and gives stable identities through case aliases', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sparkii-win-probe-'));
    const file = join(root, 'Sample.txt');
    await writeFile(file, 'x');
    const probe = createWindowsPathProbe({
      ...baseOptions,
      home: root,
      dataDir: join(root, 'data'),
    });

    const first = await probe.inspect(file);
    const alias = await probe.inspect(file.toUpperCase());
    expect(first.canonicalPath.toLowerCase()).toBe(file.toLowerCase());
    expect(alias.identity).toBe(first.identity);
    expect(await probe.isSameObject(file, file.toUpperCase())).toBe(true);
  });

  it('checks descendant boundaries by segment rather than sibling prefixes', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'sparkii-win-boundary-'));
    const project = join(parent, 'project');
    const sibling = join(parent, 'project-copy');
    await mkdir(project);
    await mkdir(sibling);
    const probe = createWindowsPathProbe({
      ...baseOptions,
      home: parent,
      dataDir: join(parent, 'data'),
    });

    expect(await probe.isSameOrDescendant(project, join(project, 'src', 'a.ts'))).toBe(true);
    expect(await probe.isSameOrDescendant(project, sibling)).toBe(false);
  });

  it('resolves a missing target through its nearest existing ancestor', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sparkii-win-missing-'));
    const target = join(root, 'not-created', 'project');
    const probe = createWindowsPathProbe({
      ...baseOptions,
      home: root,
      dataDir: join(root, 'data'),
    });

    const inspected = await probe.inspect(target);
    expect(inspected.exists).toBe(false);
    expect(inspected.isDirectory).toBe(false);
    expect(inspected.nearestExistingAncestor.toLowerCase()).toBe(root.toLowerCase());
    expect(inspected.identity).toContain('missing:');
    expect(await probe.isSameOrDescendant(root, target)).toBe(true);
  });

  it('resolves a junction alias to the same object identity', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sparkii-win-junction-'));
    const real = join(root, 'real');
    const link = join(root, 'link');
    await mkdir(real);
    await symlink(real, link, 'junction');
    const probe = createWindowsPathProbe({
      ...baseOptions,
      home: root,
      dataDir: join(root, 'data'),
    });

    const direct = await probe.inspect(real);
    const alias = await probe.inspect(link);
    expect(alias.canonicalPath.toLowerCase()).toBe(real.toLowerCase());
    expect(alias.identity).toBe(direct.identity);
    expect(alias.isReparsePoint).toBe(true);
  });

  it('reads the reparse attribute through the default Windows API path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sparkii-win-attribute-'));
    const file = join(root, 'ordinary.txt');
    await writeFile(file, 'x');
    const options: WindowsPlatformOptions = {
      ...baseOptions,
      home: root,
      dataDir: join(root, 'data'),
    };
    delete options.readReparsePointAttribute;

    const inspected = await createWindowsPathProbe(options).inspect(file);
    expect(inspected.isReparsePoint).toBe(false);
  });

  it('detects non-symlink reparse points through Windows file attributes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sparkii-win-reparse-'));
    const file = join(root, 'placeholder.txt');
    await writeFile(file, 'x');
    const readReparsePointAttribute = vi.fn(async () => 16);
    const probe = createWindowsPathProbe({
      ...baseOptions,
      home: root,
      dataDir: join(root, 'data'),
      readReparsePointAttribute,
    });

    const inspected = await probe.inspect(file);
    expect(inspected.isReparsePoint).toBe(true);
    expect(readReparsePointAttribute).toHaveBeenCalledWith(file);
  });

  it('rejects relative paths, device paths, and alternate data streams', async () => {
    const probe = createWindowsPathProbe(baseOptions);
    await expect(probe.inspect('relative\\path')).rejects.toThrow(/absolute/i);
    await expect(probe.inspect('\\\\.\\C:\\Windows')).rejects.toThrow(/device/i);
    await expect(probe.inspect('C:\\Windows\\file.txt:secret')).rejects.toThrow(/stream/i);
  });
});
