/**
 * DESIGN.md is the consistency contract: tokens, type scale, radii and spacing. These tests
 * read the contract and the surface stylesheet together, so a one-sided edit (design or CSS)
 * fails here instead of shipping two products.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sparkiiDark, sparkiiLight } from '@sparkii/theme';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const design = readFileSync(resolve(repo, 'DESIGN.md'), 'utf8');
const css = readFileSync(resolve(repo, 'apps/desktop/agents/tender-radar/surface/radar.css'), 'utf8');

/**
 * The surface declares no palette of its own any more: every `--x: …` in its token
 * block is an alias into packages/theme/src/sparkii.ts (DESIGN.md "真源是…").
 * These helpers walk that chain, so the contract is still checked numerically
 * against DESIGN.md — only now the value is read where it lives.
 */
function aliasOf(name: string): string {
  return new RegExp(`${name}:([^;]+);`).exec(css)?.[1].trim() ?? '';
}

function resolveAlias(value: string, variant: 'light' | 'dark'): string {
  const alias = /^var\(--([a-zA-Z]+)-([a-zA-Z0-9-]+)\)$/.exec(value);
  if (!alias) return value;
  const [, group, key] = alias;
  const tokens = variant === 'dark' ? sparkiiDark : sparkiiLight;
  const bucket = (tokens as unknown as Record<string, Record<string, string>>)[group!];
  return bucket?.[key!] ?? `unresolved:--${group}-${key}`;
}

function quotedHexAfter(label: string): string[] {
  const line = design.split('\n').find((entry) => entry.includes(label)) ?? '';
  // v2 的边框是 8 位 alpha 十六进制（`#00000014`），所以取值同时接受 6 位与 8 位。
  return [...line.matchAll(/`#([0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?)`/g)].map((match) => `#${match[1].toUpperCase()}`);
}

const scale = (/字号刻度\s*([\d.\s/]+)px/.exec(design)?.[1] ?? '')
  .split('/')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value));
const radii = {
  card: Number(/卡片\/面板\s*(\d+)px/.exec(design)?.[1]),
  button: Number(/按钮\s*(\d+)px/.exec(design)?.[1]),
  control: Number(/小控件\s*(\d+)px/.exec(design)?.[1]),
};

describe('tender radar follows the DESIGN.md contract', () => {
  it('parses a real contract out of DESIGN.md (guards the assertions below)', () => {
    expect(scale).toEqual([11.5, 12, 13, 14, 15, 18, 22, 28]);
    expect(radii).toEqual({ card: 12, button: 10, control: 8 });
    expect(quotedHexAfter('背景').length).toBeGreaterThan(0);
  });

  it('only sets font sizes from the type scale', () => {
    const literal = [...css.matchAll(/font-size:\s*([\d.]+)px/g)].map((match) => Number(match[1]));
    const offScale = literal.filter((value) => !scale.includes(value));
    expect(offScale).toEqual([]);
    // Sizes that used to be off-scale should now come from the token variables.
    expect(css).toMatch(/\.radar-heading h1\s*\{[^}]*font-size:var\(--fs-xl\)/);
    expect(css).toMatch(/\.detail-title-row h1\s*\{[^}]*font-size:var\(--fs-lg\)/);
  });

  it('declares the light tokens from DESIGN.md verbatim', () => {
    const [background, surface, ...borders] = quotedHexAfter('背景');
    // 取值由主题源提供（DESIGN.md 已声明真源），表面只允许写别名：
    // 这就是“契约 ↔ 主题源 ↔ 表面”三方一致，而不是把十六进制拄进表面。
    expect(resolveAlias(aliasOf('--bg'), 'light').toUpperCase()).toBe(background);
    expect(resolveAlias(aliasOf('--surface'), 'light').toUpperCase()).toBe(surface);
    expect(resolveAlias(aliasOf('--border'), 'light').toUpperCase()).toBe(borders[0]);
    // 表面自己不得重复这些值（重复就是第二个真源）。
    expect(css).not.toContain(`--bg:${background};`);
  });

  it('declares the dark tokens from DESIGN.md verbatim', () => {
    const dark = css.slice(css.indexOf('html.dark .tender-radar'));
    const line = dark.split('}')[0];
    const [background, surface, ...borders] = quotedHexAfter('暗色 token');
    // 暗色同样以主题源为准：表面不再维护第二份暗色令牌。
    expect(sparkiiDark.color.bg.toUpperCase()).toBe(background);
    expect(sparkiiDark.color.surface.toUpperCase()).toBe(surface);
    expect(sparkiiDark.color.border.toUpperCase()).toBe(borders[0]);
    expect(sparkiiDark.color.borderStrong.toUpperCase()).toBe(borders[1]);
    // 仅允许保留没有平台令牌的局部语义（私有标记紫）。
    expect(line).not.toMatch(/--(?:bg|surface|border|text|primary|green|amber|red|gray):/);
  });

  it('uses one radius grammar: card, button and control radii come from tokens', () => {
    // 圆角刻度写在 DESIGN.md，真源把它落地成 --radius-*，表面只引用令牌。
    expect(css).toContain('--r-card:var(--radius-card)');
    expect(css).toContain('--r-btn:var(--radius-button)');
    expect(css).toContain('--r-ctl:var(--radius-control)');
    expect(sparkiiLight.radius.card).toBe(`${radii.card}px`);
    expect(sparkiiLight.radius.button).toBe(`${radii.button}px`);
    expect(sparkiiLight.radius.control).toBe(`${radii.control}px`);
    expect(css).toMatch(/\.btn\s*\{[^}]*border-radius:var\(--r-btn\)/);
    expect(css).toMatch(/\.card\s*\{[^}]*border-radius:var\(--r-card\)/);
    expect(css).toMatch(/\.note-card\s*\{[^}]*border-radius:var\(--r-card\)/);
    // Ad-hoc pixel radii were the drift: none may remain outside the token block.
    const body = css.slice(css.indexOf('.tender-radar *'));
    expect([...body.matchAll(/border-radius:\s*(\d+)px/g)].map((match) => Number(match[1])))
      .toEqual(expect.not.arrayContaining([9, 10, 11, 13]));
  });

  it('keeps the last list row clear of the floating chat launcher', () => {
    const narrow = css.slice(css.indexOf('@container (max-width:1439px)'));
    const block = narrow.slice(0, narrow.indexOf('\n}'));
    expect(block).toMatch(/\.chat-fab\s*\{\s*display:flex/);
    expect(block).toMatch(/\.radar-content\s*\{[^}]*padding-bottom:\s*([4-9]\d)px/);
  });

  it('keeps pill heights equal so badges and status pills line up in one row', () => {    const heightOf = (selector: string) => Number(new RegExp(`${selector}\\s*\\{[^}]*height:(\\d+)px`).exec(css)?.[1]);
    expect(heightOf('\\.badge')).toBe(heightOf('\\.status-pill'));
  });
});
