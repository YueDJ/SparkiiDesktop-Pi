import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(desktopRoot, '..', '..');

function read(relative: string): string {
  return readFileSync(join(repoRoot, relative), 'utf8');
}

describe('boot splash (P0-3)', () => {
  it('ships a pure HTML/CSS splash in public/boot.html without scripts or privileged APIs', () => {
    const path = join(desktopRoot, 'public', 'boot.html');
    expect(existsSync(path)).toBe(true);
    const html = readFileSync(path, 'utf8');
    expect(html).toContain('Sparkii');
    expect(html).toContain('正在准备运行环境');
    expect(html).toContain('重试');
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/window\.(sparkii|require|process)\b/i);
    expect(html).not.toMatch(/nodeIntegration|preload/i);
  });

  it('loads the splash before provisioning/assembly and keeps an inline dev fallback', () => {
    const src = read('apps/desktop/electron/main/index.ts');
    const splashIndex = src.indexOf('await loadBootSplash(win, devServerUrl)');
    const ensureIndex = src.indexOf('ensureSearchTools(process.env');
    const assembleIndex = src.indexOf('rt = await assemble(');
    expect(splashIndex).toBeGreaterThan(0);
    expect(ensureIndex).toBeGreaterThan(splashIndex);
    expect(assembleIndex).toBeGreaterThan(splashIndex);
    expect(src).toContain("join(__dirname, '../../dist/boot.html')");
    expect(src).toContain('data:text/html;charset=utf-8');
    expect(src).toContain('VITE_DEV_SERVER_URL');
    expect(src).toContain('showBootError');
  });

  it('logs provisioning start/complete, starts tools independently, and aborts on quit', () => {
    const src = read('apps/desktop/electron/main/index.ts');
    expect(src).toContain("msg: 'runtime provision start'");
    expect(src).toContain("msg: 'runtime provision complete'");
    expect(src).toContain("msg: 'runtime ensure failed'");
    expect(src).toContain("msg: 'runtime verify'");
    expect(src).toMatch(/app\.on\('before-quit', \(\) => \{ provisionAbort\.abort\(\); \}\);/);
    expect(src).toContain('ensureSearchTools(process.env, toolsDir');
    expect(src).toContain('ensurePortableGit({');
    expect(src).not.toContain('await ensureRuntime(');
    // Nav guard must be installed before the app page is loaded.
    expect(src.indexOf('will-navigate')).toBeLessThan(src.indexOf("win.loadFile(join(__dirname, '../../dist/index.html'))"));
  });

  it('defers knowledge scrub until after the app page is shown', () => {
    const src = read('apps/desktop/electron/main/index.ts');
    const appLoad = src.indexOf("win.loadFile(join(__dirname, '../../dist/index.html'))");
    const scrub = src.indexOf('knowledgeScrub.sweep()');
    expect(appLoad).toBeGreaterThan(0);
    expect(scrub).toBeGreaterThan(appLoad);
    expect(src).not.toContain('rt.knowledgeScrub = knowledgeScrub;\n  void knowledgeScrub.sweep');
  });
});
