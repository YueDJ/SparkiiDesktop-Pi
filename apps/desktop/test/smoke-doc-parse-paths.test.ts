// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  desktopRoot,
  resolveAppOutDir,
  resolveCliPath,
} from '../scripts/smoke-cli-paths.mjs';

const repoRoot = resolve(desktopRoot, '..', '..');
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('item 381 smoke CLI path resolution (review B1)', () => {
  it('resolves relative CLI paths against process.cwd(), not apps/desktop', () => {
    const base = mkdtempSync(join(tmpdir(), 'sparkii-smoke-path-'));
    dirs.push(base);
    expect(resolveCliPath('apps/desktop/out/win-unpacked', base))
      .toBe(join(base, 'apps', 'desktop', 'out', 'win-unpacked'));
    expect(resolveAppOutDir('apps/desktop/out/win-unpacked', base))
      .toBe(join(base, 'apps', 'desktop', 'out', 'win-unpacked'));
    expect(resolveAppOutDir('out/win-unpacked', join(base, 'apps', 'desktop')))
      .toBe(join(base, 'apps', 'desktop', 'out', 'win-unpacked'));
    expect(resolveAppOutDir('apps/desktop/out/win-unpacked', base))
      .not.toContain(join('apps', 'desktop', 'apps', 'desktop'));
  });

  it('keeps absolute paths as-is and defaults omitted --app-out to apps/desktop/out/win-unpacked', () => {
    const absolute = resolve(tmpdir(), 'sparkii-absolute-out');
    expect(resolveCliPath(absolute)).toBe(absolute);
    expect(resolveAppOutDir(undefined)).toBe(join(desktopRoot, 'out', 'win-unpacked'));
  });

  it('documented repo-root command resolves --app-out to <repo>/apps/desktop/out/win-unpacked (no doubled path)', () => {
    const missingRel = 'apps/desktop/out/__sparkii_missing_for_path_test__';
    let stderr = '';
    try {
      execFileSync(
        process.execPath,
        ['apps/desktop/scripts/smoke-doc-parse-bundle.mjs', '--app-out', missingRel, '--skip-ipc'],
        { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (error) {
      const e = error as { stderr?: string; stdout?: string; status?: number };
      stderr = `${e.stderr ?? ''}${e.stdout ?? ''}`;
      expect(e.status).not.toBe(0);
    }
    expect(stderr).toContain(join(repoRoot, missingRel, 'resources', 'app.asar'));
    expect(stderr).not.toContain(join('apps', 'desktop', 'apps', 'desktop'));
  });

  it('packaged smoke resolves relative --exe against repo-root cwd without doubling', () => {
    const missingExe = 'apps/desktop/out/win-unpacked/__missing__Sparkii.exe';
    let stderr = '';
    try {
      execFileSync(
        process.execPath,
        ['apps/desktop/scripts/smoke-doc-parse-packaged.mjs', '--exe', missingExe],
        { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (error) {
      const e = error as { stderr?: string; stdout?: string; status?: number };
      stderr = `${e.stderr ?? ''}${e.stdout ?? ''}`;
      expect(e.status).not.toBe(0);
    }
    expect(stderr).toContain(join(repoRoot, missingExe));
    expect(stderr).not.toContain(join('apps', 'desktop', 'apps', 'desktop'));
  });
});
