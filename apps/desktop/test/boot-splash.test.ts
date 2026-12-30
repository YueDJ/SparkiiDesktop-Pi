import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  createAppWindowOptions,
  createSplashWindowOptions,
  lockSplashNavigation,
} from '../electron/main/boot-window.js';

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
    const splashIndex = src.indexOf('await loadBootSplash(splashWin, devServerUrl)');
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

  it('builds a splash window without preload and locks its navigation before loading', () => {
    const splash = createSplashWindowOptions({ backgroundColor: '#fff' });
    expect(splash.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    });
    expect(splash.webPreferences).not.toHaveProperty('preload');
    const appWin = createAppWindowOptions({ backgroundColor: '#fff', preloadPath: 'C:/preload/index.cjs' });
    expect(appWin.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: 'C:/preload/index.cjs',
    });

    let openHandler: ((details: { url: string }) => { action: string }) | undefined;
    let navigateListener: ((event: { preventDefault(): void }, url: string) => void) | undefined;
    const fakeContents = {
      setWindowOpenHandler: vi.fn((handler: (details: { url: string }) => { action: 'deny' }) => {
        openHandler = handler;
      }),
      on: vi.fn((event: string, listener: (event: { preventDefault(): void }, url: string) => void) => {
        if (event === 'will-navigate') navigateListener = listener;
        return fakeContents;
      }),
    };
    lockSplashNavigation(fakeContents);
    expect(fakeContents.setWindowOpenHandler).toHaveBeenCalledTimes(1);
    expect(openHandler!({ url: 'https://evil.example/' })).toEqual({ action: 'deny' });
    const preventDefault = vi.fn();
    navigateListener!({ preventDefault }, 'https://evil.example/');
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it('index uses a dedicated no-preload splash window and only creates the preload app window after assemble', () => {
    const src = read('apps/desktop/electron/main/index.ts');
    const splashCreate = src.indexOf('new BrowserWindow(createSplashWindowOptions(');
    const lockIndex = src.indexOf('lockSplashNavigation(splashWin.webContents');
    const loadSplashIndex = src.indexOf('await loadBootSplash(splashWin, devServerUrl)');
    const assembleIndex = src.indexOf('rt = await assemble(');
    const appCreate = src.indexOf('new BrowserWindow(createAppWindowOptions(');
    const splashClose = src.indexOf('splashWin.destroy()');
    expect(splashCreate).toBeGreaterThan(0);
    expect(lockIndex).toBeGreaterThan(splashCreate);
    expect(loadSplashIndex).toBeGreaterThan(lockIndex);
    expect(assembleIndex).toBeGreaterThan(loadSplashIndex);
    expect(appCreate).toBeGreaterThan(assembleIndex);
    expect(splashClose).toBeGreaterThan(appCreate);
    expect(src).not.toContain('loadBootSplash(win,');
    expect(src).not.toContain('webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: join(__dirname, \'../preload/index.cjs\') }');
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
