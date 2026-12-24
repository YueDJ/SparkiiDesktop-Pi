import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProtectedRoot, WorkspacePathProbe } from '@sparkii/approval';
import { createTrustedDirStore } from '../electron/main/security/trusted-dirs.js';

const key = (v: string) => v.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const existing = new Set<string>();
function probe(): WorkspacePathProbe {
  return {
    inspect: async (target) => ({
      displayPath: target, canonicalPath: target, identity: `object:${key(target)}`,
      nearestExistingAncestor: target,
      isDirectory: existing.has(key(target)),
      isReparsePoint: false,
      exists: existing.has(key(target)),
    }),
    isSameOrDescendant: async (root, target) => {
      const r = key(root); const t = key(target);
      return t === r || t.startsWith(`${r}/`);
    },
    isSameObject: async (a, b) => key(a) === key(b),
  };
}

const roots: ProtectedRoot[] = [
  { path: 'C:/Users/me', policy: 'boundary', riskClass: 'deny' },
  { path: 'C:/Windows', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'system' },
  { path: 'C:/Users/me/.ssh', policy: 'closure', riskClass: 'high-risk', highRiskCategory: 'credentials' },
];

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'sparkii-trusted-'));
  existing.add('c:/projects/proj');
  existing.add('c:/windows');
  existing.add('c:/users/me/.ssh');
  const events: Array<Record<string, unknown>> = [];
  const store = createTrustedDirStore({
    dataDir, probe: probe(), protectedRoots: roots,
    audit: { append: async (e) => { events.push(e); } },
    actor: () => 'u1',
  });
  await store.init();
  return { dataDir, store, events };
}

describe('TrustedDirStore', () => {
  it('adds a normal directory, persists it, audits and lists it immediately', async () => {
    const { store, events, dataDir } = await setup();
    const added = await store.add('C:/projects/proj', 'settings');
    expect(added.ok).toBe(true);
    expect(store.paths()).toEqual(['C:/projects/proj']);
    expect(readFileSync(join(dataDir, 'settings.json'), 'utf8')).toContain('C:/projects/proj');
    expect(events.at(-1)).toMatchObject({ action: 'trust-dir.added', resource: 'C:/projects/proj' });
  });

  it('rejects roots, home root, high-risk dirs, workspace roots/parents, missing and non-directory targets', async () => {
    const { store } = await setup();
    for (const bad of ['C:/', '/', 'C:/Users/me', 'C:/Windows', 'C:/Users/me/.ssh', 'C:/projects/not-exist']) {
      const result = await store.add(bad, 'settings');
      expect(result.ok, bad).toBe(false);
    }
    existing.add('c:/ws');
    const ws = await store.add('C:/ws', 'settings', { workspaceRoot: 'C:/ws' });
    expect(ws.ok).toBe(false);
    existing.add('c:/parent');
    existing.add('c:/parent/ws');
    const parent = await store.add('C:/parent', 'settings', { workspaceRoot: 'C:/parent/ws' });
    expect(parent.ok).toBe(false);
  });

  it('removes a trusted dir immediately, persists and audits', async () => {
    const { store, events } = await setup();
    await store.add('C:/projects/proj', 'settings');
    expect(await store.remove('C:/projects/proj')).toEqual({ ok: true });
    expect(store.paths()).toEqual([]);
    expect(events.at(-1)).toMatchObject({ action: 'trust-dir.removed', resource: 'C:/projects/proj' });
  });

  it('reloads persisted entries on a new store instance', async () => {
    const { store, dataDir } = await setup();
    await store.add('C:/projects/proj', 'approval-card');
    const next = createTrustedDirStore({ dataDir, probe: probe(), protectedRoots: roots });
    await next.init();
    expect(next.list()).toMatchObject([{ path: 'C:/projects/proj', source: 'approval-card' }]);
  });

  it('rejects backslash drive roots, UNC roots and ancestors of deny roots', async () => {
    const { store } = await setup();
    existing.add('d:');
    existing.add('//server/share');
    existing.add('c:/users');
    for (const bad of ['D:\\', '\\\\server\\share\\', 'C:\\Users', '\\\\?\\C:\\']) {
      const result = await store.add(bad, 'settings');
      expect(result.ok, bad).toBe(false);
    }
  });

  it('rejects workspace ancestors and any configured workspaceRoots for settings IPC', async () => {
    const { store } = await setup();
    existing.add('c:/users/me/documents/sparkii/workspaces');
    existing.add('c:/users/me/documents/sparkii/workspaces/general');
    const project = 'C:/Users/me/Documents/Sparkii/workspaces/general/proj-a';
    expect((await store.add(
      'C:/Users/me/Documents/Sparkii/workspaces',
      'settings',
      { workspaceRoot: project, workspaceRoots: [project] },
    )).ok).toBe(false);
    expect((await store.add(
      'C:/Users/me/Documents/Sparkii/workspaces/general',
      'settings',
      { workspaceRoots: [project] },
    )).ok).toBe(false);
  });

  it('dropping invalid persisted entries during init and keeps valid ones', async () => {
    const { writeFileSync } = await import('node:fs');
    const dataDir = mkdtempSync(join(tmpdir(), 'sparkii-trusted-init-'));
    existing.add('d:');
    existing.add('//server/share');
    existing.add('c:/users');
    existing.add('c:/projects/proj');
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      approvalTrustedDirs: [
        { path: 'D:\\', addedAt: 1, source: 'settings' },
        { path: '\\\\server\\share\\', addedAt: 1, source: 'settings' },
        { path: 'C:\\Users', addedAt: 1, source: 'settings' },
        { path: 'C:/projects/proj', addedAt: 2, source: 'approval-card' },
      ],
    }));
    const store = createTrustedDirStore({ dataDir, probe: probe(), protectedRoots: roots });
    await store.init();
    expect(store.paths()).toEqual(['C:/projects/proj']);
    expect(store.list()).toMatchObject([{ path: 'C:/projects/proj', source: 'approval-card' }]);
  });
});
