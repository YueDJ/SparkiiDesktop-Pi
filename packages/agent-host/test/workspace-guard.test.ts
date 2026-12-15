import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { isPathInside, resolveWorkspacePath } from '../src/workspace-guard.js';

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

  it('returns structured actionable codes for outside, reserved and trust-anchor targets', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'ws-resolve-deny-'));
    mkdirSync(join(ws, '.sparkii'));
    writeFileSync(join(ws, '.env'), 'SECRET=1', 'utf8');
    const outside = await resolveWorkspacePath(ws, '../outside.txt');
    expect(outside.ok).toBe(false);
    if (!outside.ok) {
      expect(outside.code).toBe('OUTSIDE_WORKSPACE');
      expect(outside.message).toContain('[OUTSIDE_WORKSPACE]');
      expect(outside.message).toContain('../outside.txt');
      expect(outside.message).toContain(ws);
      expect(outside.suggestion).toBeTruthy();
    }
    const reserved = await resolveWorkspacePath(ws, '.sparkii/memory.json');
    expect(reserved.ok).toBe(false);
    if (!reserved.ok) expect(reserved.code).toBe('PLATFORM_RESERVED');
    const anchor = await resolveWorkspacePath(ws, '.env');
    expect(anchor.ok).toBe(false);
    if (!anchor.ok) {
      expect(anchor.code).toBe('TRUST_ANCHOR');
      expect(anchor.message).toContain('TRUST_ANCHOR');
    }
  });

  it('rejects internal symlink/junction components for mutation tools without following them', async () => {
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
    // Escape through a link still reports OUTSIDE_WORKSPACE (never hands the target on).
    const outside = mkdtempSync(join(tmpdir(), 'ws-guard-outside-'));
    symlinkSync(outside, join(ws, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    const escaped = await resolveWorkspacePath(ws, 'escape/secret.txt', { rejectReparse: true });
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) expect(escaped.code).toBe('OUTSIDE_WORKSPACE');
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
    // Main normalizes the target and returns a canonical path outside the lexical link root.
    const canonical = await resolveWorkspacePath(linkRoot, join(realWs, 'input', 'manifest.md'), { rejectReparse: true });
    expect(canonical.ok).toBe(true);
    if (canonical.ok) {
      expect(canonical.canonicalPath).toBe(join(realWs, 'input', 'manifest.md'));
      expect(canonical.relativePath).toBe('input/manifest.md');
    }
  });
});
