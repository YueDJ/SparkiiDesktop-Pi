/**
 * Drift guard for the agent surfaces.
 *
 * DESIGN.md names `packages/theme/src/sparkii.ts` as the single truth for token
 * values. A surface that hardcodes a hex, a font size off the 11.5/12/13/14/15/
 * 18/22/28 scale, a radius outside 8/10/12/14/999 or a literal shadow silently
 * forks that truth: it still renders, so nothing catches it until the palette
 * and the surface disagree. This test is the catch.
 *
 * The allowlists below are deliberate: every entry is a value the contract lets
 * a surface own itself (paper previews, and one domain colour that has no
 * platform token).
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sparkiiDark, sparkiiLight } from '@sparkii/theme';
import { cssVariables } from '../../../packages/theme/src/tokens.js';

const AGENTS = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'agents');

/** Surface files and the literal colour values each may keep. */
const SURFACES: Array<{ file: string; hex: string[] }> = [
  { file: 'bid-writing/surface/styles.css', hex: [] },
  { file: 'contract-review/surface/styles.css', hex: ['#fff'] },
  { file: 'procurement-review/surface/styles.css', hex: [] },
  {
    // #fff/#111 draw the document preview; the purple pair marks private rows
    // and has no platform token (dark override included).
    file: 'tender-radar/surface/radar.css',
    hex: ['#fff', '#111', '#6d28d9', '#f5f3ff', '#c4b5fd', '#251a45'],
  },
];

const RADIUS_SCALE = ['8', '10', '12', '14', '999'];

describe.each(SURFACES)('$file', ({ file, hex }) => {
  const css = readFileSync(resolve(AGENTS, file), 'utf8');

  it('hardcodes no colour outside the allowlist', () => {
    const allowed = new Set(hex.map((value) => value.toLowerCase()));
    // `mask-image` 的 `#000` 是**不透明度档位**（alpha stencil），不画到屏幕上，
    // 也不参与调色板：它只决定哪一段看得见。把它当“硬编码颜色”判红，会把
    // 一条永远不该跟着主题走的掩码修成跟主题走（暗色下反而会錯）。
    // 所以这条扫描只看**真正上色**的声明；其余声明（background/color/border…）
    // 仍然逐字扫描，allowlist 之外一个 hex 也不放过。
    const painted = css.replace(/^[ \t]*(?:-webkit-)?mask(?:-image)?\s*:[^;}]*[;}]?/gm, '');
    const hardcoded = [...painted.matchAll(/#[0-9a-fA-F]{3,8}\b/g)]
      .map((match) => match[0].toLowerCase())
      .filter((value) => !allowed.has(value));
    expect(hardcoded).toEqual([]);
  });

  it('takes every font size from the contract scale', () => {
    expect([...css.matchAll(/font-size:\s*[0-9.]+px/g)].map((match) => match[0])).toEqual([]);
    expect([...css.matchAll(/font:\s*[0-9.]+px/g)].map((match) => match[0])).toEqual([]);
  });

  it('takes every radius from the contract scale', () => {
    const offScale = [...css.matchAll(/border-radius:\s*([0-9.]+)px/g)]
      .map((match) => match[1])
      .filter((size) => !RADIUS_SCALE.includes(size));
    expect(offScale).toEqual([]);
  });

  it('does not hand-write a shadow', () => {
    expect([...css.matchAll(/box-shadow:[^;}]*rgba\(/g)].map((match) => match[0])).toEqual([]);
  });

  it('keeps dark mode to the theme tokens', () => {
    expect(css).not.toContain('.theme-dark');
    // Match whole rules only: a comment that mentions html.dark must not look like a rule.
    for (const [, block] of css.matchAll(/^[ \t]*html\.dark[^{}\n]*\{([^}]*)\}/gm)) {
      expect(block).not.toMatch(/--(?:bg|surface|border|text|primary|green|amber|red|gray)\b:/);
    }
  });

  it('only references variables that resolve', () => {
    // An undefined custom property is silently invalid at computed-value time, so
    // a typo like var(--radius-sm) renders as nothing at all.
    const emitted = new Set([
      ...cssVariables(sparkiiLight).matchAll(/--[a-zA-Z0-9-]+(?=:)/g),
      ...cssVariables(sparkiiDark, '.dark').matchAll(/--[a-zA-Z0-9-]+(?=:)/g),
    ].map((match) => match[0]));
    const declaredHere = new Set([...css.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map((match) => match[1]));
    const referenced = [...css.matchAll(/var\((--[a-zA-Z0-9-]+)/g)].map((match) => match[1]);
    expect([...new Set(referenced)].filter((name) => !emitted.has(name) && !declaredHere.has(name))).toEqual([]);
  });
});
