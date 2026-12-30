import type { BrowserWindowConstructorOptions, NativeImage } from 'electron';

export interface WindowChromeOptions {
  icon?: NativeImage;
  backgroundColor: string;
}

const BASE_WINDOW_OPTIONS = {
  width: 1280,
  height: 820,
  minWidth: 960,
  minHeight: 640,
  frame: false,
  title: 'Sparkii',
  autoHideMenuBar: true,
  show: false,
} as const;

/** Splash window: no preload, no Node, isolated context (no privileged preload API ever runs here). */
export function createSplashWindowOptions(opts: WindowChromeOptions): BrowserWindowConstructorOptions {
  return {
    ...BASE_WINDOW_OPTIONS,
    backgroundColor: opts.backgroundColor,
    ...(opts.icon ? { icon: opts.icon } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
}

/** Application window: preload is attached only after assemble, immediately before loading the app page. */
export function createAppWindowOptions(
  opts: WindowChromeOptions & { preloadPath: string },
): BrowserWindowConstructorOptions {
  return {
    ...BASE_WINDOW_OPTIONS,
    backgroundColor: opts.backgroundColor,
    ...(opts.icon ? { icon: opts.icon } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: opts.preloadPath,
    },
  };
}

export interface SplashNavigationTarget {
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
  on(event: 'will-navigate', listener: (event: { preventDefault(): void }, url: string) => void): unknown;
}

/**
 * Lock the splash webContents down before its very first load: deny every window-open
 * request and block every subsequent navigation attempt (the splash has no links/scripts).
 */
export function lockSplashNavigation(contents: SplashNavigationTarget): void {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => {
    event.preventDefault();
  });
}
