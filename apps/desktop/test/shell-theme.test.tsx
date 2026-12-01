import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { initTheme, readSavedTheme, resolveTheme, setTheme } from '../src/shell/theme.js';
import { SettingsAppearancePane } from '../src/shell/SettingsAppearancePane.js';

function stubMatchMedia(initialDark: boolean) {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  let dark = initialDark;
  const mql = {
    media: '(prefers-color-scheme: dark)',
    get matches() {
      return dark;
    },
    onchange: null,
    addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => listeners.add(cb),
    removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => listeners.delete(cb),
    addListener: (cb: (event: MediaQueryListEvent) => void) => listeners.add(cb),
    removeListener: (cb: (event: MediaQueryListEvent) => void) => listeners.delete(cb),
    dispatchEvent: () => true,
  };
  window.matchMedia = ((_query: string) => mql) as unknown as typeof window.matchMedia;
  return {
    setDark(next: boolean) {
      dark = next;
      for (const listener of listeners) listener({ matches: next, media: mql.media } as MediaQueryListEvent);
    },
    listenerCount: () => listeners.size,
  };
}

afterEach(() => {
  cleanup();
  document.documentElement.className = '';
  localStorage.clear();
  document.getElementById('sparkii-theme-tokens')?.remove();
  // @ts-expect-error test cleanup of the jsdom stub
  delete window.matchMedia;
});

describe('shell theme', () => {
  it('initTheme injects token styles and restores the saved theme', () => {
    localStorage.setItem('sparkii-theme', 'dark');
    expect(initTheme()).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    const style = document.getElementById('sparkii-theme-tokens') as HTMLStyleElement | null;
    expect(style).not.toBeNull();
    expect(style!.textContent).toContain(':root {');
    expect(style!.textContent).toContain('.dark {');
    expect(style!.textContent).toContain('--color-primary: #16181C');
    expect(style!.textContent).toContain('--control-height-md');
  });

  it('reads light by default and accepts system as a stored choice', () => {
    expect(readSavedTheme()).toBe('light');
    localStorage.setItem('sparkii-theme', 'system');
    expect(readSavedTheme()).toBe('system');
  });

  it('setTheme toggles the dark class and persists the choice', () => {
    initTheme();
    setTheme('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('sparkii-theme')).toBe('dark');
    setTheme('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(localStorage.getItem('sparkii-theme')).toBe('light');
  });

  it('system follows prefers-color-scheme immediately and stays persisted', () => {
    const media = stubMatchMedia(true);
    localStorage.setItem('sparkii-theme', 'system');
    expect(initTheme()).toBe('system');
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    media.setDark(false);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(localStorage.getItem('sparkii-theme')).toBe('system');

    media.setDark(true);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(media.listenerCount()).toBe(1);
  });

  it('stops following the system once an explicit theme is chosen', () => {
    const media = stubMatchMedia(false);
    initTheme();
    setTheme('system');
    expect(media.listenerCount()).toBe(1);

    setTheme('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(media.listenerCount()).toBe(0);
    media.setDark(true);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('resolves system against the current OS preference', () => {
    stubMatchMedia(true);
    expect(resolveTheme('system')).toBe('dark');
    expect(resolveTheme('light')).toBe('light');
    expect(resolveTheme('dark')).toBe('dark');
  });

  it('appearance pane offers light, dark and system and applies the system choice', () => {
    const media = stubMatchMedia(true);
    render(<SettingsAppearancePane />);
    fireEvent.click(screen.getByRole('combobox', { name: '主题' }));
    expect(screen.getByRole('menuitem', { name: /浅色/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /深色/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: /跟随系统/ }));

    expect(localStorage.getItem('sparkii-theme')).toBe('system');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    media.setDark(false);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });
});
