/**
 * P2-6 黑白打印第二编码 —— 灰阶可辨差 > 阈值。
 *
 * 旧口径：7 张真图全单一蓝色系，fill 灰阶亮度差 ≤10（#EFF6FF/#F0FDF4/#FFF7ED 几乎同灰），
 * 黑白打印后只能靠纹理（且甘特第 1 组无纹理）。
 * 新契约：结构图/流程图分组同时有 明度（灰阶差 ≥10）+ 纹理 + 线型；甘特有纹理 + 边线 dash。
 */
import { describe, it, expect } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeSpec } from '../shared/figures/figure-converter.js';
import { toHtml } from '../shared/figures/figure-html.js';
import { EXPORT_PALETTE, GRAY_TONES } from '../shared/figures/figure-palette.js';

const FIXTURE_DIR = join(__dirname, 'fixtures', 'figure-quality');
const FIXTURES = [
  'emergency-flow',
  'impl-org',
  'impl-schedule',
  'install-flow',
  'iot-platform',
  'ops-workflow',
  'water-process',
] as const;

/** 白底正文/次要文字在浅底上的对比度（WCAG）：新底最深的 #B9CEEF 也要 ≥4.5。 */
function relativeLuma(hex: string): number {
  const n = Number.parseInt(hex.replace('#', ''), 16);
  const channels = [n >> 16, (n >> 8) & 255, n & 255].map((value) => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

const gray255 = (hex: string): number => relativeLuma(hex) * 255;

describe('P2-6 黑白第二编码（明度 + 纹理 + 线型）', () => {
  it('灰阶可辨差 > 10（相邻两档 fill 的灰阶亮度差）', () => {
    expect(GRAY_TONES.length).toBeGreaterThanOrEqual(6);
    for (let i = 1; i < GRAY_TONES.length; i += 1) {
      const diff = Math.abs(gray255(GRAY_TONES[i - 1].fill) - gray255(GRAY_TONES[i].fill));
      expect(diff, `tone-${i - 1} vs tone-${i} 灰阶差 ${diff.toFixed(1)}`).toBeGreaterThan(10);
    }
    // 底色上的深色文字/次要文字仍可读（WCAG AA 4.5:1）。
    const ink2 = relativeLuma(EXPORT_PALETTE.textSecondary);
    for (const tone of GRAY_TONES) {
      const contrast = (relativeLuma(tone.fill) + 0.05) / (ink2 + 0.05);
      expect(contrast, `${tone.fill} 上次要文字对比度`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('每档纹理/线型唯一：6 档 pattern 互不相同、至少 3 种 border 线型', () => {
    expect(new Set(GRAY_TONES.map((tone) => tone.pattern)).size).toBe(GRAY_TONES.length);
    expect(new Set(GRAY_TONES.map((tone) => tone.border)).size).toBeGreaterThanOrEqual(3);
  });

  it('7 张真图都带第二编码：结构/流程有 tone-N，甘特有 pattern + 边线 dash', () => {
    const report: Array<{ name: string; toneClasses: number; patterns: number; dashes: number }> = [];
    for (const name of FIXTURES) {
      const spec = normalizeSpec(JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8')));
      if (!spec) throw new Error(`${name} spec 无法识别`);
      const html = toHtml(spec).html;
      const toneClasses = new Set([...html.matchAll(/class="[^"]*\btone-(\d+)\b/g)].map((m) => m[1])).size;
      const patterns = new Set([...html.matchAll(/<pattern id="([^"]+)"/g)].map((m) => m[1])).size;
      const dashes = new Set([...html.matchAll(/stroke-dasharray="([^"]+)"/g)].map((m) => m[1])).size;
      report.push({ name, toneClasses, patterns, dashes });
      if (spec.type === 'gantt') {
        expect(patterns, `${name} 甘特分组纹理`).toBeGreaterThanOrEqual(2);
        expect(dashes, `${name} 甘特分组边线线型`).toBeGreaterThanOrEqual(2);
      } else {
        expect(toneClasses, `${name} 灰阶 tone 分组`).toBeGreaterThanOrEqual(2);
      }
    }
    const reportPath = process.env.FIGURE_GRAY_REPORT;
    if (reportPath) {
      mkdirSync(join(reportPath, '..'), { recursive: true });
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    }
  });
});
