/**
 * DESIGN.md is the consistency contract: tokens, type scale, radii and spacing. These tests
 * read the contract and the surface stylesheet together, so a one-sided edit (design or CSS)
 * fails here instead of shipping two products.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const design = readFileSync(resolve(repo, 'DESIGN.md'), 'utf8');
const css = readFileSync(resolve(repo, 'apps/desktop/agents/tender-radar/surface/radar.css'), 'utf8');

function quotedHexAfter(label: string): string[] {
  const line = design.split('\n').find((entry) => entry.includes(label)) ?? '';
  return [...line.matchAll(/`#([0-9A-Fa-f]{6})`/g)].map((match) => `#${match[1].toUpperCase()}`);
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
    expect(css).toContain(`--bg:${background};`);
    expect(css).toContain(`--surface:${surface};`);
    expect(css).toContain(`--border:${borders[0]};`);
  });

  it('declares the dark tokens from DESIGN.md verbatim', () => {
    const dark = css.slice(css.indexOf('html.dark .tender-radar'));
    const line = dark.split('}')[0];
    const [background, surface, ...borders] = quotedHexAfter('暗色 token');
    expect(line).toContain(`--bg:${background};`);
    expect(line).toContain(`--surface:${surface};`);
    expect(line).toContain(`--border:${borders[0]};`);
    expect(line).toContain(`--border-strong:${borders[1]};`);
  });

  it('uses one radius grammar: card, button and control radii come from tokens', () => {
    expect(css).toContain(`--r-card:${radii.card}px`);
    expect(css).toContain(`--r-btn:${radii.button}px`);
    expect(css).toContain(`--r-ctl:${radii.control}px`);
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
