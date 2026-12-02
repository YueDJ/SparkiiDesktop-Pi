import { describe, it, expect, afterEach } from 'vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { initTheme, readSavedTheme, resolveTheme, setTheme, type ThemeChoice } from '../src/shell/theme.js';
import { SettingsAppearancePane } from '../src/shell/SettingsAppearancePane.js';

/** 外观 pane 完全受控：宿主（App）持有选择，这里照 App 的接法搭一个壳。 */
function AppearanceHarness({ initial = 'system' as ThemeChoice }) {
  const [choice, setChoice] = useState<ThemeChoice>(initial);
  return (
    <SettingsAppearancePane
      choice={choice}
      onChange={(next) => {
        setTheme(next);
        setChoice(next);
      }}
    />
  );
}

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
    render(<AppearanceHarness />);
    const group = screen.getByRole('radiogroup', { name: '主题' });
    expect(within(group).getAllByRole('radio').map((radio) => radio.textContent)).toEqual(['浅色', '深色', '跟随系统']);
    fireEvent.click(within(group).getByRole('radio', { name: '跟随系统' }));

    expect(localStorage.getItem('sparkii-theme')).toBe('system');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    media.setDark(false);
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    // 系统外观变化只改实际主题，不改用户的选择，也不把高亮挪走。
    expect(within(group).getByRole('radio', { name: '跟随系统' }).getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem('sparkii-theme')).toBe('system');
  });

  it('appearance pane is controlled: the current choice comes from the host, not from its own storage', () => {
    stubMatchMedia(false);
    localStorage.setItem('sparkii-theme', 'dark');
    render(<SettingsAppearancePane choice="light" onChange={() => {}} />);
    // 存储里是 dark，但宿主说浅色：面板必须显示宿主的浅色，不能自读一份。
    const group = screen.getByRole('radiogroup', { name: '主题' });
    expect(within(group).getByRole('radio', { name: '浅色' }).getAttribute('aria-checked')).toBe('true');
    expect(within(group).getByRole('radio', { name: '深色' }).getAttribute('aria-checked')).toBe('false');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('三张预览卡与三段控件是同一个选择：点深色卡片就生效，卡片自己标「当前」', () => {
    stubMatchMedia(false);
    render(<AppearanceHarness initial="light" />);
    const cards = screen.getByRole('group', { name: '主题预览' });
    const darkCard = () => within(cards).getByRole('button', { name: /^深色/ });
    expect(within(cards).getAllByRole('button')).toHaveLength(3);
    expect(darkCard().getAttribute('aria-pressed')).toBe('false');
    expect(within(cards).getByRole('button', { name: /^浅色/ }).getAttribute('aria-pressed')).toBe('true');
    // 未选中的卡写它的说明，选中的写「当前」。
    expect(darkCard().textContent).toContain('可选');
    expect(within(cards).getByRole('button', { name: /^浅色/ }).textContent).toContain('当前');

    fireEvent.click(darkCard());

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('sparkii-theme')).toBe('dark');
    expect(darkCard().getAttribute('aria-pressed')).toBe('true');
    expect(darkCard().textContent).toContain('当前');
    // 三段控件同步到同一个选择。
    expect(screen.getByRole('radio', { name: '深色' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: '浅色' }).getAttribute('aria-checked')).toBe('false');
  });

  it('预览卡自身的配色不跟着当前主题反转：深色卡永远画深色', () => {
    stubMatchMedia(false);
    const { container, rerender } = render(<SettingsAppearancePane choice="light" onChange={() => {}} />);
    const darkMini = () => container.querySelector('.ui-theme-mini--dark') as HTMLElement;
    expect(darkMini()).toBeTruthy();
    expect(container.querySelector('.ui-theme-mini--light')).toBeTruthy();
    expect(container.querySelector('.ui-theme-mini--system')).toBeTruthy();
    // 卡片用的是固定的浅 / 深 class，而不是当前主题的 token；换选择不改变它们的类名。
    rerender(<SettingsAppearancePane choice="dark" onChange={() => {}} />);
    expect(darkMini()).toBeTruthy();
    expect(container.querySelector('.ui-theme-mini--light')).toBeTruthy();
  });
});
