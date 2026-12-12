/**
 * 聊天面板 2c 的账本层：`session-flags` 记录多了一个 `lastContext` 字段。
 *
 * 这里钉四件事：
 *   - 加字段不改既有含义：隐私两个布尔值的解析、序列化与加字段之前一模一样；
 *   - `lastContext` 缺了 / 写坏了只是「未知」，不会被猜成某个默认模式；
 *   - 历史列表的相对时间与倒序各只有一份口径（壳层侧栏与面板共用）；
 *   - 三种显示（可用标题 / 已不可用 / 未知）在纯函数这一层就能证明。
 */
import { describe, expect, it } from 'vitest';
import { relativeTimeLabel } from '../src/session-display-name.js';
import {
  historyContextLabel,
  parseLastContext,
  parseSessionFlags,
  parseSessionRecord,
  serializeSessionFlags,
  sortSessionsRecentFirst,
} from '../agents/tender-radar/surface/session-history.js';

const OFF = { privateModelAllowed: false, personalContextAllowed: false };

describe('session-flags 记录 · 只加字段，不改既有含义', () => {
  it('写进去再读回来：隐私两个开关与 lastContext 都在', () => {
    const content = serializeSessionFlags({ privateModelAllowed: true, personalContextAllowed: false }, '2026-12-12T00:00:00.000Z', { mode: 'tender', tenderId: 'demo-tender-001' });
    expect(parseSessionRecord(content)).toEqual({
      privacy: { privateModelAllowed: true, personalContextAllowed: false },
      lastContext: { mode: 'tender', tenderId: 'demo-tender-001' },
    });
    // 老的读法（采用路径用的那个）行为不变：只拿隐私两个开关。
    expect(parseSessionFlags(content)).toEqual({ privateModelAllowed: true, personalContextAllowed: false });
  });

  it('不传 lastContext 时那条键根本不写：老记录的形状原样保留', () => {
    const content = serializeSessionFlags(OFF, '2026-12-12T00:00:00.000Z');
    expect(content).not.toContain('lastContext');
    expect(parseSessionRecord(content)).toEqual({ privacy: OFF, lastContext: null });
  });

  it('lastContext 写坏 / 模式认不出：只是「未知」，隐私那半边照读', () => {
    for (const lastContext of [{ mode: 'tmr' }, { tenderId: 'x' }, 'none', 42, null]) {
      const record = parseSessionRecord(JSON.stringify({ ...OFF, recordedAt: '', lastContext }));
      expect(record?.privacy).toEqual(OFF);
      expect(record?.lastContext).toBeNull();
    }
    expect(parseLastContext({ mode: 'list' })).toEqual({ mode: 'list' });
    // tenderId 不是字符串就当没有：宁可说「已不可用」，也不要拼一个怪 id。
    expect(parseLastContext({ mode: 'tender', tenderId: 7 })).toEqual({ mode: 'tender' });
  });

  it('账本损坏 / 缺失：整条记录当"没有记录"（采用前会再问一次）', () => {
    expect(parseSessionRecord('not json')).toBeNull();
    expect(parseSessionRecord('{}')).toBeNull();
    expect(parseSessionRecord(null)).toBeNull();
    expect(parseSessionFlags('{"privateModelAllowed":true}')).toBeNull();
  });
});

describe('历史项 · 最后使用的上下文（三种显示）', () => {
  const titles: Record<string, string> = { 'demo-tender-001': '某园区直饮水设备采购' };
  const titleOf = (id: string) => titles[id];

  it('商机还在列表里：显示标题', () => {
    expect(historyContextLabel({ mode: 'tender', tenderId: 'demo-tender-001' }, titleOf)).toBe('商机：某园区直饮水设备采购');
  });

  it('商机已删 / 不在这份列表里：「某商机（已不可用）」', () => {
    expect(historyContextLabel({ mode: 'tender', tenderId: 'deleted' }, titleOf)).toBe('某商机（已不可用）');
    expect(historyContextLabel({ mode: 'tender' }, titleOf)).toBe('某商机（已不可用）');
  });

  it('老会话没有这个字段：「未知」，绝不默认成「当前列表」', () => {
    expect(historyContextLabel(null, titleOf)).toBe('未知');
  });

  it('列表 / 不带上下文两种模式各有自己的说法', () => {
    expect(historyContextLabel({ mode: 'list' }, titleOf)).toBe('当前列表');
    expect(historyContextLabel({ mode: 'none' }, titleOf)).toBe('不带上下文');
  });
});

describe('历史项 · 相对时间与倒序', () => {
  const now = Date.UTC(2026, 11, 12, 4, 0, 0);
  it('相对时间按壳层侧栏同一份口径：刚刚 / 分钟前 / 小时前 / 日期', () => {
    expect(relativeTimeLabel(now - 5_000, now)).toBe('刚刚');
    expect(relativeTimeLabel(now - 10 * 60_000, now)).toBe('10 分钟前');
    expect(relativeTimeLabel(now - 3 * 3_600_000, now)).toBe('3 小时前');
    expect(relativeTimeLabel(now - 20 * 86_400_000, now)).toMatch(/^\d{2}\/\d{2}$/);
    // 没有时间戳（早期记录）不算「刚刚」：留空比编一个时间更诚实。
    expect(relativeTimeLabel(undefined, now)).toBe('');
  });

  it('按最近使用倒序，缺 updatedAt 的排最后', () => {
    const rows = [
      { id: 'old', updatedAt: 1_000 },
      { id: 'unknown' },
      { id: 'fresh', updatedAt: 9_000 },
      { id: 'mid', updatedAt: 5_000 },
    ];
    expect(sortSessionsRecentFirst(rows).map((row) => row.id)).toEqual(['fresh', 'mid', 'old', 'unknown']);
    // 不改调用方给的数组。
    expect(rows.map((row) => row.id)).toEqual(['old', 'unknown', 'fresh', 'mid']);
  });
});
