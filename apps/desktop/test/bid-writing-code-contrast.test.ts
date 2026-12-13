/**
 * 代码区（`.bw-modal-payload`）的前景/背景对比度守卫。
 *
 * 只看类名不够：这条 bug 就是「类名都对、颜色却是一对几乎同亮的深色」——
 * 浅色主题下 `background: #16181C`（toastBg）+ `color: #14161A`（正文色）≈ 1.02:1，
 * 图源代码在截图里就是一块看不见的黑色块。
 *
 * 所以这里把**实际声明的**前景/背景解析出来（沿 `--bw-*` 别名链追到
 * `packages/theme/src/sparkii.ts` 的真实令牌值），再用 WCAG 公式算对比度：
 * 浅色与深色各算一次，两者都必须 ≥ 4.5（正文级 AA）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sparkiiDark, sparkiiLight, type DesignTokens } from '@sparkii/theme';

// 反馈渠道的样式搬到了 `shared/feedback/feedback.css`（工作台与雷达共用一份）：
// 代码区（`.bw-modal-payload`）与选中段都在那边，两处拼起来当成同一份样式表读。
const STYLES = [
  readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'styles.css'), 'utf8'),
  readFileSync(join(__dirname, '..', 'shared', 'feedback', 'feedback.css'), 'utf8'),
].join('\n');

/** 取一条规则块（第一个 `.selector {` 到它的 `}`）。 */
function ruleBody(selector: string): string {
  const start = STYLES.indexOf(`${selector} {`);
  expect(start, `缺少规则 ${selector}`).toBeGreaterThanOrEqual(0);
  return STYLES.slice(start + selector.length + 2, STYLES.indexOf('}', start));
}

/** 规则里某个属性的声明值（未解析 var）。 */
function declaration(body: string, property: string): string {
  const match = body.match(new RegExp(`(?:^|[;{\\s])${property}:\\s*([^;]+);`));
  expect(match, `缺少属性 ${property}`).toBeTruthy();
  return match![1].trim();
}

/**
 * 别名表：`.bw-root` 里的 `--bw-*: var(--color-*)`，以及反馈渠道那层
 * `--fb-*: var(--bw-*, ...)`（`.ui-fb`）——顺着这两层追到主题令牌。
 */
function aliases(): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of ruleBody('.bw-root').matchAll(/(--bw-[a-zA-Z0-9-]+):\s*var\((--[a-zA-Z0-9-]+)\)/g)) {
    out.set(match[1], match[2]);
  }
  const start = STYLES.indexOf('.ui-fb {');
  const layer = start < 0 ? '' : STYLES.slice(start, STYLES.indexOf('}', start));
  for (const match of layer.matchAll(/(--fb-[a-zA-Z0-9-]+):\s*var\((--bw-[a-zA-Z0-9-]+)/g)) {
    out.set(match[1], match[2]);
  }
  return out;
}

/** 主题对象 → CSS 变量名（与 packages/theme/src/tokens.ts 的 cssVariables 同构）。 */
function cssVarsOf(tokens: DesignTokens): Map<string, string> {
  const out = new Map<string, string>();
  for (const group of ['color', 'spacing', 'radius', 'shadow', 'font', 'control', 'motion', 'z'] as const) {
    for (const [key, value] of Object.entries(tokens[group])) out.set(`--${group}-${key}`, value);
  }
  return out;
}

/** 把 `var(--a, var(--b))` 一路追到真实色值；追不到就原样返回（让断言失败可读）。 */
function resolveColor(value: string, tokens: DesignTokens): string {
  const alias = aliases();
  const vars = cssVarsOf(tokens);
  let current = value.trim();
  for (let i = 0; i < 10; i += 1) {
    const match = current.match(/^var\((--[a-zA-Z0-9-]+)(?:,\s*(.+))?\)$/);
    if (!match) break;
    const [, name, fallback] = match;
    // 别名（`--bw-*`）先换成它指向的主题变量，再继续往下追。
    const target = alias.get(name);
    if (target) {
      current = `var(${target})`;
      continue;
    }
    const direct = vars.get(name);
    if (direct) {
      current = direct.trim();
      break;
    }
    current = (fallback ?? name).trim();
  }
  return current;
}

function channels(color: string): [number, number, number] | null {
  const hex = color.trim();
  if (hex.startsWith('#')) {
    const raw = hex.slice(1);
    const parts = raw.length === 3 || raw.length === 4
      ? [0, 1, 2].map((i) => Number.parseInt(`${raw[i]}${raw[i]}`, 16))
      : [0, 2, 4].map((i) => Number.parseInt(raw.slice(i, i + 2), 16));
    return [parts[0], parts[1], parts[2]];
  }
  const rgb = hex.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null;
}

function luminance(color: string): number {
  const rgb = channels(color);
  expect(rgb, `无法解析颜色：${color}`).toBeTruthy();
  const [r, g, b] = rgb!.map((value) => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg: string, bg: string): number {
  const [a, b] = [luminance(fg), luminance(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

describe('代码区对比度（读声明的实际颜色，两套主题各算一次）', () => {
  const payload = ruleBody('.bw-modal-payload');
  const foreground = declaration(payload, 'color');
  const background = declaration(payload, 'background');

  it('浅色主题：代码区前景/背景 ≥ 4.5（旧值 var(--bw-text) 只有 1.02，会红）', () => {
    const fg = resolveColor(foreground, sparkiiLight);
    const bg = resolveColor(background, sparkiiLight);
    expect(bg.toLowerCase()).toBe(sparkiiLight.color.toastBg.toLowerCase());
    expect(fg.toLowerCase()).toBe(sparkiiLight.color.toastText.toLowerCase());
    expect(round(contrast(fg, bg))).toBeGreaterThanOrEqual(4.5);
  });

  it('深色主题：代码区前景/背景 ≥ 4.5', () => {
    const fg = resolveColor(foreground, sparkiiDark);
    const bg = resolveColor(background, sparkiiDark);
    expect(bg.toLowerCase()).toBe(sparkiiDark.color.toastBg.toLowerCase());
    expect(fg.toLowerCase()).toBe(sparkiiDark.color.toastText.toLowerCase());
    expect(round(contrast(fg, bg))).toBeGreaterThanOrEqual(4.5);
  });

  it('光标与选中段也有配色（深底上不能沿用页面全局的浅色选中底）', () => {
    expect(declaration(payload, 'caret-color')).toBe('var(--fb-code-text)');
    const selection = ruleBody('.bw-modal-payload::selection');
    const onLight = {
      fg: resolveColor(declaration(selection, 'color'), sparkiiLight),
      bg: resolveColor(declaration(selection, 'background'), sparkiiLight),
    };
    const onDark = {
      fg: resolveColor(declaration(selection, 'color'), sparkiiDark),
      bg: resolveColor(declaration(selection, 'background'), sparkiiDark),
    };
    expect(round(contrast(onLight.fg, onLight.bg))).toBeGreaterThanOrEqual(4.5);
    expect(round(contrast(onDark.fg, onDark.bg))).toBeGreaterThanOrEqual(4.5);
  });

  it('全文件 guard：拿 --bw-code-bg 当底的规则不许再用 --bw-text 当字色', () => {
    const offenders: string[] = [];
    for (const match of STYLES.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const [, selector, body] = match;
      if (!/background:\s*var\(--bw-code-bg/.test(body)) continue;
      if (/color:\s*var\(--bw-text\s*[,)]/.test(body)) offenders.push(selector.trim().split('\n').pop()!.trim());
    }
    expect(offenders).toEqual([]);
  });
});
