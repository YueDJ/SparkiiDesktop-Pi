import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  isPathInside,
  preflightToolPath,
  resolveAuthorizedReadPath,
  resolveWorkspacePath,
} from '../src/workspace-guard.js';

describe('isPathInside', () => {
  it('accepts exact root and nested paths', () => {
    expect(isPathInside('C:/ws', 'C:/ws')).toBe(true);
    expect(isPathInside('C:/ws', 'C:/ws/a/b.txt')).toBe(true);
    expect(isPathInside('C:/ws', 'C:/ws/../ws/c.txt')).toBe(true);
  });
  it('rejects parent escape and sibling prefixes', () => {
    expect(isPathInside('C:/ws', 'C:/ws/../evil.txt')).toBe(false);
    expect(isPathInside('C:/ws', 'C:/ws2/x.txt')).toBe(false);
    expect(isPathInside('C:/ws', 'C:/')).toBe(false);
  });
});

describe('resolveWorkspacePath', () => {
  it('resolves relative paths against workspaceRoot and returns canonical path', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'ws-resolve-'));
    mkdirSync(join(ws, 'input'));
    writeFileSync(join(ws, 'input', 'manifest.md'), '# list', 'utf8');
    const resolved = await resolveWorkspacePath(ws, 'input/manifest.md');
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.canonicalPath).toBe(join(ws, 'input', 'manifest.md'));
      expect(resolved.relativePath).toBe('input/manifest.md');
      expect(resolved.workspaceRoot).toBe(ws);
    }
  });

  it('allows outside and credential paths locally (Main is the authority), keeps hard denies', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'ws-resolve-local-'));
    mkdirSync(join(ws, '.sparkii'));
    writeFileSync(join(ws, '.env'), 'SECRET=1', 'utf8');
    const outside = await resolveWorkspacePath(ws, '../outside.txt');
    expect(outside.ok).toBe(true);
    const anchor = await resolveWorkspacePath(ws, '.env');
    expect(anchor.ok).toBe(true);
    const reserved = await resolveWorkspacePath(ws, '.sparkii/memory.json');
    expect(reserved.ok).toBe(false);
    if (!reserved.ok) expect(reserved.code).toBe('PLATFORM_RESERVED');
    expect(await resolveAuthorizedReadPath('/outside/a.txt', { rejectReparse: true })).toMatchObject({ ok: true });
    expect(await resolveAuthorizedReadPath('/ws/.env', { rejectReparse: true })).toMatchObject({ ok: true });
    expect(await preflightToolPath('/ws', '/ws/.sparkii/a.txt')).toMatchObject({
      ok: false,
      code: 'PLATFORM_RESERVED',
    });
  });

  it('rejects internal symlink/junction components and hard-link aliases without following them', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'ws-guard-links-'));
    mkdirSync(join(ws, 'target'), { recursive: true });
    writeFileSync(join(ws, 'target', 'keep.txt'), 'keep', 'utf8');
    symlinkSync(join(ws, 'target'), join(ws, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const linked = await resolveWorkspacePath(ws, 'link/keep.txt', { rejectReparse: true });
    expect(linked.ok).toBe(false);
    if (!linked.ok) {
      expect(linked.code).toBe('REPARSE_POINT');
      expect(linked.message).toContain('[REPARSE_POINT]');
      expect(linked.resolvedPath).toContain('link');
    }
    const outside = mkdtempSync(join(tmpdir(), 'ws-guard-outside-'));
    symlinkSync(outside, join(ws, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    const escaped = await resolveWorkspacePath(ws, 'escape/secret.txt', { rejectReparse: true });
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) expect(escaped.code).toBe('REPARSE_POINT');

    const original = join(ws, 'target', 'keep.txt');
    const alias = join(ws, 'hardlink.txt');
    linkSync(original, alias);
    const hardlink = await resolveAuthorizedReadPath(alias, { rejectReparse: true });
    expect(hardlink).toMatchObject({ ok: false, code: 'HARDLINK' });
    const hardlinkPreflight = await preflightToolPath(ws, 'hardlink.txt');
    expect(hardlinkPreflight).toMatchObject({ ok: false, code: 'HARDLINK' });
  });

  it('accepts relative and canonical paths when workspaceRoot itself is a symlink/junction', async () => {
    const realWs = mkdtempSync(join(tmpdir(), 'ws-root-real-'));
    mkdirSync(join(realWs, 'input'), { recursive: true });
    writeFileSync(join(realWs, 'input', 'manifest.md'), '# list', 'utf8');
    const base = mkdtempSync(join(tmpdir(), 'ws-root-link-'));
    const linkRoot = join(base, 'workspace-link');
    symlinkSync(realWs, linkRoot, process.platform === 'win32' ? 'junction' : 'dir');

    const relative = await resolveWorkspacePath(linkRoot, 'input/manifest.md', { rejectReparse: true });
    expect(relative.ok).toBe(true);
    if (relative.ok) {
      expect(relative.canonicalPath).toBe(join(realWs, 'input', 'manifest.md'));
      expect(relative.relativePath).toBe('input/manifest.md');
    }
    const canonical = await resolveWorkspacePath(linkRoot, join(realWs, 'input', 'manifest.md'), { rejectReparse: true });
    expect(canonical.ok).toBe(true);
    if (canonical.ok) {
      expect(canonical.canonicalPath).toBe(join(realWs, 'input', 'manifest.md'));
      expect(canonical.relativePath).toBe('input/manifest.md');
    }
  });
});
