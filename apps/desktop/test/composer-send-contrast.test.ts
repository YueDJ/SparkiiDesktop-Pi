/**
 * 发送键（`ChatComposer` 的 `.ui-composer-send`）的可辨识性契约。
 *
 * 事故：招标雷达的发送键是一块灰，图标看不见。两条规则在打：
 *  1. `radar.css` 的 `.tender-radar button { color: inherit }` 是 (0,1,1)，
 *     盖掉了 `.ui-composer-send` 的 `color: var(--color-onPrimary)`，图标从
 *     “主色底上的反色”变成正文色——浅色近黑配近黑、深色反白配反白。
 *  2. `.tender-radar button:disabled { opacity: .48 }` 又把整颗键（底 + 图标）
 *     一起减光，禁用的雷达发送键因此连一个可见图标像素都不剩。
 *
 * 这个测试从两个方向锁住它：共用的 `.ui-composer-send` 必须用成对的令牌，
 * 并且表面层的裸 `button` 重置不许命中共用组件。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sparkiiDark, sparkiiLight, type DesignTokens } from '@sparkii/theme';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const uiCss = readFileSync(resolve(repo, 'packages/ui/src/styles.css'), 'utf8');
const radarCss = readFileSync(resolve(repo, 'apps/desktop/agents/tender-radar/surface/radar.css'), 'utf8');

/** 解析出所有 `selector { body }` 规则（这份 CSS 里没有嵌套规则）。 */
function rules(css: string): Array<{ selector: string; body: string }> {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .map(([, selector, body]) => ({ selector: selector!.trim(), body: body!.trim() }));
}

function ruleFor(css: string, selector: string): string {
  const found = rules(css).filter((rule) => rule.selector === selector);
  expect(found, `缺少规则 ${selector}`).toHaveLength(1);
  return found[0]!.body;
}

/** sRGB 相对亮度 → WCAG 对比度。 */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  const linear = (value: number) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linear(r!) + 0.7152 * linear(g!) + 0.0722 * linear(b!);
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}
const colorOf = (tokens: DesignTokens, name: string): string => tokens.color[name]!;

describe('composer send button', () => {
  it('enabled: primary background with its onPrimary pair', () => {
    const body = ruleFor(uiCss, '.ui-composer-send');
    expect(body).toContain('background: var(--color-primary)');
    expect(body).toContain('color: var(--color-onPrimary)');
    // 图标颜色只许走令牌，不许写死 #fff / currentColor 以外的色值。
    expect(body).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it('hover uses primaryHover and press uses primaryActive', () => {
    expect(ruleFor(uiCss, '.ui-composer-send:hover:not(:disabled)')).toContain('background: var(--color-primaryHover)');
    expect(ruleFor(uiCss, '.ui-composer-send:active:not(:disabled)')).toContain('background: var(--color-primaryActive)');
  });

  it('disabled: disabledBg background with a textMuted icon, not a dimmed whole button', () => {
    const body = ruleFor(uiCss, '.ui-composer-send:disabled');
    expect(body).toContain('background: var(--color-disabledBg)');
    expect(body).toContain('color: var(--color-textMuted)');
    // 以前是 `opacity: .35`：底和图标一起减光，两者同明度 → 看起来是一块灰。
    expect(body).not.toMatch(/opacity/);
    // 禁用态不响应 hover：hover 规则本身带着 :not(:disabled) 守卫。
    expect(uiCss).toMatch(/\.ui-composer-send:hover:not\(:disabled\)/);
  });

  it('both themes keep the token pairs legible', () => {
    for (const tokens of [sparkiiLight, sparkiiDark]) {
      const enabled = contrast(colorOf(tokens, 'primary'), colorOf(tokens, 'onPrimary'));
      const disabled = contrast(colorOf(tokens, 'disabledBg'), colorOf(tokens, 'textMuted'));
      // 图标是 UI 图形（非文字），WCAG 1.4.11 要求 3:1；这里按正文 4.5:1 要求。
      expect(enabled).toBeGreaterThanOrEqual(4.5);
      expect(disabled).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('tender radar surface resets', () => {
  /** 表面层的裸 `button` 规则里不许出现会命中共用组件的声明。 */
  function leakingRules(declaration: RegExp): string[] {
    return rules(radarCss)
      .filter((rule) => rule.selector.includes('.tender-radar button'))
      .filter((rule) => declaration.test(rule.body))
      .map((rule) => rule.selector)
      .filter((selector) => !EXCLUDES_SHARED.test(selector))
      .map((selector) => `${selector}`);
  }

  // 排除必须写在 `:where()` 里：`button:not(...)` 会把特异性从 (0,1,1) 抬到 (0,2,1)，
  // 于是 `.btn.primary` (0,2,0) 反而输给它，雷达自己的主按钮标签变成正文色
  // （浅色近黑底上不可读）。:`where()` 不贡献特异性，排除前后一致。
  const EXCLUDES_SHARED = /:where\(:not\(\[class\*="ui-"\]\)\)/;

  it('does not repaint shared (ui-*) buttons with inherited text colour', () => {
    // 事故根因：`.tender-radar button { color: inherit }` 盖掉 .ui-composer-send 的 onPrimary。
    expect(leakingRules(/(^|;)\s*color:\s*inherit/)).toEqual([]);
  });

  it('does not dim shared buttons as a whole, so a disabled icon stays visible', () => {
    expect(leakingRules(/(^|;)\s*opacity\s*:/)).toEqual([]);
  });

  it('keeps the reset at its original specificity, so surface rules still win', () => {
    // `:not()` 本身算一层类，会把 `.tender-radar button` 抬到高于 `.btn.primary`。
    const reset = rules(radarCss).filter((rule) => /color:\s*inherit/.test(rule.body)
      && rule.selector.includes('.tender-radar button'));
    expect(reset).toHaveLength(1);
    expect(reset[0]!.selector).toMatch(EXCLUDES_SHARED);
    expect(reset[0]!.selector).not.toMatch(/button:not\(/);
    expect(reset[0]!.selector).not.toMatch(/button\./);
  });
});
