import { describe, expect, it } from 'vitest';
import { moneyText } from '../agents/tender-radar/surface/model.js';

/**
 * 真机 bug（Wave 3 现场）：相似案例卡片第二行显示 `¥0 万`，而同一张卡的摘要写着
 * 「…中标，金额 150元」。根因是 `moneyText` 把所有金额一律折成「万」并保留 1 位小数，
 * 于是 150/10000 = 0.015 四舍五入成 0，1200 显示成 ¥0.1 万（真值 1000，差 17%）。
 * 物证：docs/superpowers/reports/shots/2026-12-13-wave3-live/04-same-province-far.png
 */
describe('moneyText 金额口径', () => {
  // 10000 是边界：中文口语里「万」这个单位只在 >= 1 万时使用，1 万以下直接用元更准确，
  // 否则 150 元会被折成 0 万、1200 元会被折成 0.1 万（两者都是错的读数）。
  it('keeps sub-10k amounts in yuan so 150 元 never renders as ¥0 万', () => {
    expect(moneyText(150)).toBe('¥150');
  });

  it('uses thousands separators for yuan amounts', () => {
    expect(moneyText(1200)).toBe('¥1,200');
  });

  it('does not switch to 万 below the 10000 boundary', () => {
    expect(moneyText(9999)).toBe('¥9,999');
    expect(moneyText(9999)).not.toContain('万');
  });

  // 四舍五入方向定死：元档四舍五入到整元，所以 9999.6 进上去成 ¥10,000。
  // 关键不是进到哪个数，而是不能出现「元档的数字 + 万单位」这种混合读数；
  // 档位只由入参决定（< 10000 元档、>= 10000 万档），不由显示值决定。
  it('rounds 9999.6 up to 整元 ¥10,000 and still keeps the 元 unit', () => {
    expect(moneyText(9999.6)).toBe('¥10,000');
    expect(moneyText(9999.6)).not.toContain('万');
  });

  it('switches to 万 with one decimal at the boundary', () => {
    expect(moneyText(10000)).toBe('¥1 万');
    // 10000/10000 = 1，不能拖成「¥1.0 万」。
    expect(moneyText(10000)).not.toContain('1.0');
  });

  // 两条规则互斥：9999.9 与 10000 的输出分别来自「元档」「万档」，绝不会「¥10,000 / ¥1.0 万」并存。
  it('keeps 元档 and 万档 mutually exclusive around the boundary', () => {
    expect(moneyText(9999.9)).toMatch(/^¥/);
    expect(moneyText(9999.9)).not.toContain('万');
    expect(moneyText(10000)?.endsWith('万')).toBe(true);
  });

  it('renders large amounts in 万 with one decimal', () => {
    expect(moneyText(1722700)).toBe('¥172.3 万');
  });

  it('renders zero as ¥0 without the 万 unit', () => {
    expect(moneyText(0)).toBe('¥0');
  });

  it('returns undefined for missing or non-finite amounts', () => {
    expect(moneyText(undefined)).toBeUndefined();
    expect(moneyText(NaN)).toBeUndefined();
    expect(moneyText(Number.POSITIVE_INFINITY)).toBeUndefined();
  });
});
