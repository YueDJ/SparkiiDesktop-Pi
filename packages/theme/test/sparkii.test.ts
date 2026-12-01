import { describe, it, expect } from 'vitest';
import { sparkiiLight, sparkiiDark, variantTheme } from '../src/sparkii.js';
import { resolveTheme, cssVariables } from '../src/tokens.js';

describe('Sparkii theme v2 tokens', () => {
  it('light and dark themes resolve as valid token sets', () => {
    expect(() => resolveTheme(sparkiiLight)).not.toThrow();
    expect(() => resolveTheme(sparkiiDark)).not.toThrow();
  });

  it('light theme carries the v2 neutral surfaces and inverted primary', () => {
    expect(sparkiiLight.color.primary).toBe('#16181C');
    expect(sparkiiLight.color.onPrimary).toBe('#FFFFFF');
    expect(sparkiiLight.color.surface).toBe('#FFFFFF');
    expect(sparkiiLight.color.bg).toBe('#F2F3F5');
    expect(sparkiiLight.radius.card).toBe('12px');
    expect(sparkiiLight.shadow.card).toBe('0 1px 2px rgba(16,18,23,.06)');
  });

  it('dark theme differs on brand and semantic colors', () => {
    expect(sparkiiDark.color.primary).toBe('#E8EAEE');
    expect(sparkiiDark.color.onPrimary).toBe('#0A0B0D');
    expect(sparkiiDark.color.bg).toBe('#09090A');
    expect(sparkiiDark.color.surface).toBe('#121316');
    expect(sparkiiDark.color.primary).not.toBe(sparkiiLight.color.primary);
    expect(sparkiiDark.shadow.card).toBe('inset 0 1px 0 #FFFFFF0A, 0 1px 2px #00000080');
    expect(sparkiiDark.shadow.overlay).toBe('0 18px 48px #0000009E');
  });

  it('emits alpha borders that are asymmetric between the two themes', () => {
    // 白底上 alpha 衰减更快，所以浅色要 8 / 14 / 18%，深色 7 / 12 / 16%。
    expect([sparkiiLight.color.border, sparkiiLight.color.borderStrong, sparkiiLight.color.controlBorder])
      .toEqual(['#00000014', '#00000024', '#0000002E']);
    expect([sparkiiDark.color.border, sparkiiDark.color.borderStrong, sparkiiDark.color.controlBorder])
      .toEqual(['#FFFFFF12', '#FFFFFF1F', '#FFFFFF29']);
  });

  it('splits semantic colours into base and ink tiers', () => {
    // 浅色徽标文字比底色深一档才能压在 10% 同色底上仍过 AA；深色两者同值。
    expect([sparkiiLight.color.risk, sparkiiLight.color.riskInk]).toEqual(['#B91C1C', '#A32222']);
    expect([sparkiiLight.color.warn, sparkiiLight.color.warnInk]).toEqual(['#C2410C', '#A8390A']);
    expect([sparkiiLight.color.ok, sparkiiLight.color.okInk]).toEqual(['#15803D', '#126B33']);
    expect([sparkiiDark.color.risk, sparkiiDark.color.riskInk]).toEqual(['#E57373', '#E57373']);
    expect([sparkiiDark.color.warn, sparkiiDark.color.warnInk]).toEqual(['#D9A05B', '#D9A05B']);
    expect([sparkiiDark.color.ok, sparkiiDark.color.okInk]).toEqual(['#4CBB87', '#4CBB87']);
  });

  it('keeps blue out of the button slot: primaryText carries the accent', () => {
    expect(sparkiiLight.color.primaryText).toBe('#2563EB');
    expect(sparkiiLight.color.primaryInk).toBe('#1D4ED8');
    expect(sparkiiDark.color.primaryText).toBe('#7FA6FF');
    expect(sparkiiLight.color.primaryHover).toBe('#23262B');
    expect(sparkiiDark.color.primaryHover).toBe('#F4F5F7');
  });

  it('cssVariables emits :root for light and .dark for dark', () => {
    expect(cssVariables(sparkiiLight)).toContain(':root {');
    expect(cssVariables(sparkiiLight)).toContain('--color-primary: #16181C');
    expect(cssVariables(sparkiiDark, '.dark')).toContain('.dark {');
    expect(cssVariables(sparkiiDark, '.dark')).toContain('--color-primary: #E8EAEE');
  });

  it('variantTheme picks light or dark token set', () => {
    expect(variantTheme('light')).toBe(sparkiiLight);
    expect(variantTheme('dark')).toBe(sparkiiDark);
  });

  it('carries component, motion and z-index tokens', () => {
    expect(sparkiiLight.control['height-md']).toBe('34px');
    expect(sparkiiLight.motion.normal).toBe('180ms');
    expect(sparkiiLight.z.modal).toBe('50');
    expect(sparkiiLight.font['size-sm']).toBe('12px');
    expect(sparkiiLight.color.controlBorder).toBe('#0000002E');
  });

  it('carries the eight-step type scale from DESIGN.md', () => {
    expect([
      sparkiiLight.font['size-xs'], sparkiiLight.font['size-sm'], sparkiiLight.font['size-md'],
      sparkiiLight.font['size-lg'], sparkiiLight.font['size-xl'], sparkiiLight.font['size-2xl'],
      sparkiiLight.font['size-3xl'], sparkiiLight.font['size-4xl'],
    ]).toEqual(['11.5px', '12px', '13px', '14px', '15px', '18px', '22px', '28px']);
  });

  it('carries the neutral tiers and accent border that the surfaces consume', () => {
    expect(sparkiiLight.color.surfaceSubtle).toBe('#F7F8FA');
    expect(sparkiiLight.color.surfaceMuted).toBe('#F1F2F4');
    expect(sparkiiLight.color.surfaceElevated).toBe('#FFFFFF');
    expect(sparkiiLight.color.textMuted).toBe('#646A72');
    expect(sparkiiLight.color.primaryBorder).toBe('rgba(37,99,235,.28)');
    expect(sparkiiDark.color.textMuted).toBe('#8C8F94');
    expect(sparkiiDark.color.surfaceElevated).toBe('#191A1D');
  });

  it('keeps three text tiers: textTertiary is gone, not aliased as a second value', () => {
    // v2 只有 text / textSecondary / textMuted 三级；两套同值同义的别名会漂移。
    expect(sparkiiLight.color.textTertiary).toBeUndefined();
    expect(sparkiiDark.color.textTertiary).toBeUndefined();
    expect(Object.keys(sparkiiLight.color).sort()).toEqual(Object.keys(sparkiiDark.color).sort());
  });

  it('gives the pressed state its own value so tapping the primary button reads', () => {
    expect(sparkiiLight.color.primaryActive).not.toBe(sparkiiLight.color.primaryHover);
    expect(sparkiiDark.color.primaryActive).not.toBe(sparkiiDark.color.primaryHover);
    expect([sparkiiLight.color.primaryHover, sparkiiLight.color.primaryActive]).toEqual(['#23262B', '#2E3238']);
    expect([sparkiiDark.color.primaryHover, sparkiiDark.color.primaryActive]).toEqual(['#F4F5F7', '#FFFFFF']);
  });

  it('keeps the disabled fill darker than the canvas so it stays visible', () => {
    expect(sparkiiLight.color.disabledBg).toBe('#E9EBEE');
    expect(sparkiiLight.color.disabledBg).not.toBe(sparkiiLight.color.bg);
    expect(sparkiiDark.color.disabledBg).toBe('#212226');
  });
});
