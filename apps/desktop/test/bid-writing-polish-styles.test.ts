/**
 * 标书写作智能体 — 与 DESIGN.md 的一致性（样式层）。
 * 判据：颜色走设计令牌（暗色主题自动生效）、字号只用 DESIGN.md 刻度、
 * 大纲滚动容器不被嵌套割裂、窄屏（≤1024）不把正文挤成零宽。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sparkiiLight } from '@sparkii/theme';

describe('bid-writing polish — 与 DESIGN.md 的一致性', () => {
  const css = readFileSync(join(__dirname, '..', 'agents', 'bid-writing', 'surface', 'styles.css'), 'utf8');
  // 令牌声明块（含浅色/暗色兜底）允许出现原始色值；CSS 其余部分必须走 var()。
  const tokenBlock = css.slice(css.indexOf('.bw-root'), css.indexOf('}', css.indexOf('.bw-root')) + 1);
  const rest = css.replace(tokenBlock, '');

  it('drives colours from design tokens so the dark theme reaches the surface', () => {
    expect(tokenBlock).toMatch(/var\(--color-bg/);
    // 令牌声明块以外不得出现任何原始色值。
    expect(rest).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(rest).toMatch(/var\(--bw-surface\)/);
    // 语义色不得自造：等待态用 warn，风险态用 risk。
    expect(tokenBlock).toMatch(/--bw-warn:\s*var\(--color-warn/);
    expect(tokenBlock).toMatch(/--bw-risk:\s*var\(--color-risk/);
  });

  it('keeps the DESIGN.md type scale (11.5/12/13/14/15/18/22/28)', () => {
    const scale = [11.5, 12, 13, 14, 15, 18, 22, 28];
    // 刻度现在只存在于真源（packages/theme/src/sparkii.ts，DESIGN.md 同步声明），
    // 表面只能引用 --font-size-*：别名的落地值必须落在刻度内，且不许再写字面字号。
    const declared = [...tokenBlock.matchAll(/--bw-font-[a-z0-9]+:\s*var\((--font-size-[a-z0-9]+)\)/g)]
      .map((m) => m[1].replace('--font-size-', 'size-'));
    expect(declared.length).toBeGreaterThan(0);
    for (const token of declared) expect(scale).toContain(Number.parseFloat(sparkiiLight.font[token]));
    expect(tokenBlock).not.toMatch(/--bw-font-[a-z0-9]+:\s*[0-9.]+px/);
    // 正文以外的字号一律走令牌，不再写死 10/11/16/20px 这类刻度外数值。
    expect(rest).not.toMatch(/font-size:\s*[0-9.]+px/);
    expect(rest).not.toMatch(/font-size:\s*(10|11|16|20|24|26)px/);
  });

  it('scopes the outline scroll container and keeps a ≤1024px layout', () => {
    expect(rest).not.toMatch(/\.bw-outline ul\s*\{/);
    expect(css).toMatch(/@media \(max-width: 1024px\)/);
    // 窄屏下 Workbench 不能因为抽屉padding 把正文挤成零宽。
    const media = css.slice(css.indexOf('@media (max-width: 1024px)'));
    expect(media).toMatch(/\.bw-columns/);
    expect(media).toMatch(/bw-drawer-open/);
  });
});
