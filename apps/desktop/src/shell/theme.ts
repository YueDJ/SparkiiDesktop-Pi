import { cssVariables, sparkiiLight, sparkiiDark } from '@sparkii/theme';

const TOKEN_STYLE_ID = 'sparkii-theme-tokens';
const THEME_STORAGE_KEY = 'sparkii-theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

export type ThemeChoice = 'light' | 'dark' | 'system';

let systemQuery: MediaQueryList | null = null;
let systemListener: (() => void) | null = null;

function ensureTokenStyle(): HTMLStyleElement {
  let style = document.getElementById(TOKEN_STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement('style');
    style.id = TOKEN_STYLE_ID;
    document.head.appendChild(style);
  }
  style.textContent = `${cssVariables(sparkiiLight)}\n${cssVariables(sparkiiDark, '.dark')}`;
  return style;
}

function prefersDark(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(DARK_QUERY).matches
      : false;
  } catch {
    return false;
  }
}

/** 把三档选择折算成当前实际外观：`system` 读操作系统偏好，不写回存储。 */
export function resolveTheme(choice: ThemeChoice): 'light' | 'dark' {
  if (choice === 'system') return prefersDark() ? 'dark' : 'light';
  return choice === 'dark' ? 'dark' : 'light';
}

export function readSavedTheme(): ThemeChoice {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return saved === 'dark' || saved === 'system' ? saved : 'light';
  } catch {
    return 'light';
  }
}

function applyChoice(choice: ThemeChoice): void {
  document.documentElement.classList.toggle('dark', resolveTheme(choice) === 'dark');
}

function stopSystemListener(): void {
  if (systemQuery && systemListener) {
    if (typeof systemQuery.removeEventListener === 'function') {
      systemQuery.removeEventListener('change', systemListener);
    } else {
      (systemQuery as unknown as { removeListener?: (cb: () => void) => void }).removeListener?.(systemListener);
    }
  }
  systemQuery = null;
  systemListener = null;
}

function startSystemListener(): void {
  if (systemListener) return;
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  systemQuery = window.matchMedia(DARK_QUERY);
  systemListener = () => applyChoice('system');
  if (typeof systemQuery.addEventListener === 'function') {
    systemQuery.addEventListener('change', systemListener);
  } else {
    (systemQuery as unknown as { addListener?: (cb: () => void) => void }).addListener?.(systemListener);
  }
}

export function initTheme(): ThemeChoice {
  ensureTokenStyle();
  const saved = readSavedTheme();
  applyChoice(saved);
  if (saved === 'system') startSystemListener();
  else stopSystemListener();
  return saved;
}

export function setTheme(choice: ThemeChoice): void {
  applyChoice(choice);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, choice);
  } catch {
    /* storage unavailable */
  }
  if (choice === 'system') startSystemListener();
  else stopSystemListener();
}
