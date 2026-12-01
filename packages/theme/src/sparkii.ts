import type { DesignTokens } from './tokens.js';

const base = {
  spacing: { xxs: '4px', xs: '8px', sm: '12px', md: '16px', lg: '20px', xl: '24px' },
  radius: { control: '8px', button: '10px', card: '12px', overlay: '14px', pill: '999px' },
  // v2 的阴影随主题反转（浅色外投影、深色内高光 + 深投影），所以每套主题各自覆盖这一组。
  shadow: { card: '0 2px 8px rgba(15,23,42,.04)', overlay: '0 8px 24px rgba(15,23,42,.12)' },
  font: {
    body: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
    mono: 'ui-monospace, SFMono-Regular, Consolas, monospace',
    'size-xs': '11.5px', 'size-sm': '12px', 'size-md': '13px', 'size-lg': '14px',
    'size-xl': '15px', 'size-2xl': '18px', 'size-3xl': '22px', 'size-4xl': '28px',
    'weight-normal': '400', 'weight-medium': '500', 'weight-semibold': '600', 'weight-bold': '700',
  },
  control: {
    'height-sm': '28px', 'height-md': '34px', 'height-lg': '40px',
    'icon-sm': '28px', 'icon-md': '34px', 'icon-lg': '40px', 'textarea-min': '64px',
  },
  motion: { fast: '120ms', normal: '180ms', slow: '240ms', ease: 'ease-out' },
  z: { base: '0', dropdown: '30', drawer: '40', modal: '50', toast: '60' },
};

/**
 * 主题 v2：两套主题共用一套语义变量，唯一的镜像差异是主按钮（浅色近黑、深色反白）。
 * 层级只靠明度与 alpha 描边表达；边框透明度两套不对称（白底上 alpha 衰减更快）。
 */
export const sparkiiLight: DesignTokens = {
  ...base,
  shadow: {
    card: '0 1px 2px rgba(16,18,23,.06)',
    overlay: '0 18px 48px rgba(16,18,23,.18)',
  },
  color: {
    bg: '#F2F3F5',
    surface: '#FFFFFF',
    surfaceSubtle: '#F7F8FA',
    surfaceMuted: '#F1F2F4',
    surfaceElevated: '#FFFFFF',
    border: '#00000014',
    borderStrong: '#00000024',
    text: '#14161A',
    textSecondary: '#4E545C',
    textTertiary: '#646A72',
    textMuted: '#646A72',
    primary: '#16181C',
    primaryHover: '#23262B',
    primaryActive: '#23262B',
    primaryText: '#2563EB',
    primaryInk: '#1D4ED8',
    primaryBg: 'rgba(37,99,235,.10)',
    primaryBorder: 'rgba(37,99,235,.28)',
    risk: '#B91C1C',
    riskInk: '#A32222',
    riskBg: 'rgba(185,28,28,.08)',
    riskBorder: 'rgba(185,28,28,.20)',
    warn: '#C2410C',
    warnInk: '#A8390A',
    warnBg: 'rgba(194,65,12,.10)',
    warnBorder: 'rgba(194,65,12,.22)',
    ok: '#15803D',
    okInk: '#126B33',
    okBg: 'rgba(21,128,61,.10)',
    okBorder: 'rgba(21,128,61,.20)',
    controlBg: '#F7F8FA',
    controlBorder: '#0000002E',
    controlBorderHover: '#00000042',
    controlFocusRing: 'rgba(37,99,235,.45)',
    disabled: 'rgba(20,22,26,.35)',
    disabledBg: '#F1F2F4',
    onPrimary: '#FFFFFF',
    toastBg: '#16181C',
    toastText: '#FFFFFF',
    modalMask: 'rgba(18,20,24,.32)',
  },
};

export const sparkiiDark: DesignTokens = {
  ...base,
  shadow: {
    card: 'inset 0 1px 0 #FFFFFF0A, 0 1px 2px #00000080',
    overlay: '0 18px 48px #0000009E',
  },
  color: {
    bg: '#09090A',
    surface: '#121316',
    surfaceSubtle: '#15161A',
    surfaceMuted: '#212226',
    surfaceElevated: '#191A1D',
    border: '#FFFFFF12',
    borderStrong: '#FFFFFF1F',
    text: '#EDEFF2',
    textSecondary: '#A6A9AE',
    textTertiary: '#8C8F94',
    textMuted: '#8C8F94',
    primary: '#E8EAEE',
    primaryHover: '#F4F5F7',
    primaryActive: '#F4F5F7',
    primaryText: '#7FA6FF',
    primaryInk: '#7FA6FF',
    primaryBg: 'rgba(127,166,255,.14)',
    primaryBorder: 'rgba(127,166,255,.30)',
    risk: '#E57373',
    riskInk: '#E57373',
    riskBg: 'rgba(229,115,115,.14)',
    riskBorder: 'rgba(229,115,115,.22)',
    warn: '#D9A05B',
    warnInk: '#D9A05B',
    warnBg: 'rgba(217,160,91,.14)',
    warnBorder: 'rgba(217,160,91,.22)',
    ok: '#4CBB87',
    okInk: '#4CBB87',
    okBg: 'rgba(76,187,135,.14)',
    okBorder: 'rgba(76,187,135,.22)',
    controlBg: '#212226',
    controlBorder: '#FFFFFF29',
    controlBorderHover: '#FFFFFF38',
    controlFocusRing: 'rgba(127,166,255,.18)',
    disabled: 'rgba(237,239,242,.35)',
    disabledBg: '#212226',
    onPrimary: '#0A0B0D',
    toastBg: '#212226',
    toastText: '#EDEFF2',
    modalMask: 'rgba(0,0,0,.55)',
  },
};

export function variantTheme(variant: 'light' | 'dark'): DesignTokens {
  return variant === 'dark' ? sparkiiDark : sparkiiLight;
}
