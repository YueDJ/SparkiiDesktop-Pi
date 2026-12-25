/**
 * 决策页的纯函数：事实表、结论、截止状态、维度名、默认排序、变更流。
 * 这些是渲染层唯一的真相来源，所以反例和正例同样重要。
 */
import { describe, expect, it } from 'vitest';
import type { Tender, TenderDetail, TenderScore, TenderTimelineItem } from '../../../packages/connectors/src/tender-radar/index.js';
import {
  buildChangeFeed, deadlineCopy, deadlineState, decisionOf, dimensionLabel, factsOf, filterOpportunities,
  privateTabs, teamTabs, DEFAULT_FILTERS, type PrivateOpportunity,
} from '../agents/tender-radar/surface/model.js';

function isoDay(offset: number, now = new Date()): string {
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function score(total: number, band: TenderScore['band'], extra: Partial<TenderScore> = {}): TenderScore {
  return {
    type: 'quick', total, band, confidence: 'high', dimensions: [],
    reasons: [`总分 ${total}`], risks: [], blockers: [], rubricVersion: 'v', modelVersion: 'v', ...extra,
  };
}

const baseTeam: Tender = {
  id: 'T1', title: '园区直饮水设备采购', kind: 'announcement', buyer: '广州某医院', region: '广州',
  category: '直饮水', budget: { amount: 800_000, currency: 'CNY' }, deadline: isoDay(9),
  publishedAt: '2026-11-01', updatedAt: '2026-11-01', version: 1, sources: [], summary: '采购直饮水设备',
  hasDetail: false, privacy: 'team',
};

const fullFacts = {
  bidNo: 'ZB-2026-001', bidMethod: '公开招标', agencyName: '某代理机构',
  signupDeadline: isoDay(-3), categoryNames: ['直饮水', '开水器'], brandNames: ['A.O.'],
  awards: [{ winnerName: '甲公司', money: { amount: 760_000, currency: 'CNY' as const } }],
  hasBidFile: true, summary: '平台摘要',
};

const manual: PrivateOpportunity = {
  kind: 'private', id: 'M1', title: '我的商机', region: '深圳', category: '商用净水',
  createdAt: '2026-11-01', updatedAt: '2026-11-01', attachments: [], timeline: [],
};

describe('factsOf', () => {
  it('renders team facts as values and points every missing row at the platform', () => {
    const rows = factsOf({ ...baseTeam, facts: fullFacts });
    const value = (key: string) => rows.find((row) => row.key === key);
    expect(value('bidNo')).toMatchObject({ label: '招标编号', value: 'ZB-2026-001', tone: 'value' });
    expect(value('bidMethod')?.value).toBe('公开招标');
    expect(value('agencyName')?.value).toBe('某代理机构');
    expect(value('signupDeadline')?.value).toContain('已截止 3 天');
    // 原始 ISO 不丢：它进 title，而不是当成给人看的字串。
    expect(value('signupDeadline')?.title).toBe(isoDay(-3));
    expect(value('categoryNames')?.value).toBe('直饮水、开水器');
    expect(value('brandNames')?.value).toBe('A.O.');
    expect(value('hasBidFile')?.value).toBe('已提供');
    expect(value('awards')?.value).toContain('甲公司');
    expect(value('awards')?.value).toContain('76');
    for (const row of rows) expect(row.value.trim()).not.toBe('');
  });

  it('marks a missing team field as missing with a platform hint, never as an empty value', () => {
    const rows = factsOf(baseTeam);
    const missing = rows.filter((row) => row.tone === 'missing');
    expect(missing.length).toBeGreaterThan(0);
    for (const row of missing) expect(row.hint).toBe('平台未提供');
    expect(rows.find((row) => row.key === 'bidNo')).toMatchObject({ tone: 'missing', hint: '平台未提供' });
    expect(rows.some((row) => row.tone === 'value' && !row.value.trim())).toBe(false);
  });

  it('gives a private row only its own local fields, with local hints', () => {
    const rows = factsOf(manual);
    expect(rows.map((row) => row.key)).toEqual(['buyer', 'region', 'category', 'budget', 'deadline', 'description']);
    for (const key of ['bidNo', 'bidMethod', 'agencyName', 'signupDeadline', 'categoryNames', 'brandNames', 'hasBidFile', 'awards']) {
      expect(rows.some((row) => row.key === key)).toBe(false);
    }
    expect(rows.find((row) => row.key === 'buyer')).toMatchObject({ tone: 'missing', hint: '未录入' });
    expect(rows.find((row) => row.key === 'budget')).toMatchObject({ tone: 'missing', hint: '未录入' });
    expect(rows.find((row) => row.key === 'category')?.value).toBe('商用净水');
  });

  it('does not pretend a tender that has not reached the award stage is missing data', () => {
    const rows = factsOf(baseTeam);
    const awards = rows.find((row) => row.key === 'awards');
    expect(awards?.tone).toBe('none');
    expect(awards?.hint).toBeUndefined();
  });
});

describe('bid timing copy · 永久去掉开标口径', () => {
  it('labels the team deadline row 投标截止 and keeps every row free of 开标', () => {
    const rows = factsOf({ ...baseTeam, facts: fullFacts });
    expect(rows.find((row) => row.key === 'deadline')?.label).toBe('投标截止');
    for (const row of rows) {
      expect(`${row.label} ${row.value} ${row.hint ?? ''}`).not.toContain('开标');
    }
  });

  it('uses 投标截止 in the overdue decision reason', () => {
    const decision = decisionOf({ ...baseTeam, deadline: isoDay(-2), score: score(88, 'strong') });
    expect(decision.reasons).toEqual(['投标截止已过 2 天']);
  });

  it('locks the awards row to wording without 开标 (reverting to 尚未开标 must turn this red)', () => {
    const awards = factsOf(baseTeam).find((row) => row.key === 'awards');
    // 平台没有开标字段：这里锁死「未到中标阶段」不能说成「尚未开标」。
    expect(awards?.value).not.toContain('开标');
    expect(awards?.value).toBe('尚未公布结果');
  });

  it('uses 投标截止 in the deadlineCopy fallback when the platform gives no time', () => {
    expect(deadlineCopy({ ...baseTeam, deadline: undefined, facts: {} } as never).text).toBe('投标截止未提供');
  });
});

describe('decisionOf', () => {
  it('gives no bid/watch/skip advice when there is no score', () => {
    const decision = decisionOf(baseTeam);
    expect(decision.verdict).toBe('unscored');
    expect(decision.label).not.toMatch(/投标|观望|放弃/);
    expect(decision.nextAction).not.toMatch(/投标|观望|放弃/);
    expect(decision.reasons.join('')).toContain('平台还没有评分结果');
  });

  it('derives bid, watch and skip from the band, blockers and the deadline', () => {
    expect(decisionOf({ ...baseTeam, score: score(88, 'strong') }).verdict).toBe('bid');
    expect(decisionOf({ ...baseTeam, score: score(70, 'follow') }).verdict).toBe('watch');
    expect(decisionOf({ ...baseTeam, score: score(58, 'watch') }).verdict).toBe('watch');
    expect(decisionOf({ ...baseTeam, score: score(30, 'reject') }).verdict).toBe('skip');
    expect(decisionOf({ ...baseTeam, score: score(20, 'excluded') }).verdict).toBe('skip');
    const blocked = decisionOf({ ...baseTeam, score: score(88, 'strong', { blockers: ['需具备特种设备安装资质'] }) });
    expect(blocked.verdict).toBe('skip');
    expect(blocked.reasons.join('')).toContain('特种设备安装资质');
    expect(decisionOf({ ...baseTeam, deadline: isoDay(-1), score: score(88, 'strong') }).verdict).toBe('skip');
  });

  it('carries urgency into the next action instead of inventing a new score', () => {
    const urgent = decisionOf({ ...baseTeam, deadline: isoDay(2), score: score(88, 'strong') });
    expect(urgent.nextAction).toContain('2');
  });
});

describe('deadlineState', () => {
  it('says signup is closed while the announcement deadline is still ahead', () => {
    const state = deadlineState({ ...baseTeam, facts: { signupDeadline: isoDay(-3) } });
    expect(state.state).toBe('signup-closed');
    expect(state.label).toBe('报名已截止');
    expect(state.signupDays).toBe(-3);
    expect(state.days).toBe(9);
  });

  it('counts the days when the deadline is still open', () => {
    expect(deadlineState(baseTeam)).toMatchObject({ state: 'open', days: 9 });
    expect(deadlineState({ ...baseTeam, deadline: isoDay(0) }).label).toContain('今天');
    expect(deadlineState({ ...baseTeam, deadline: isoDay(-2) })).toMatchObject({ state: 'closed', days: -2 });
    expect(deadlineState({ ...baseTeam, deadline: undefined })).toMatchObject({ state: 'unknown', days: null });
  });
});

describe('dimensionLabel', () => {
  it('prefers the platform reason and hides an unknown key with no reason', () => {
    expect(dimensionLabel('category', '品类高度匹配')).toBe('品类高度匹配');
    expect(dimensionLabel('category')).toBeNull();
    expect(dimensionLabel('mystery', '  ')).toBeNull();
    expect(dimensionLabel('品类匹配')).toBe('品类匹配');
  });
});

describe('default (recommended) ordering', () => {
  const row = (id: string, total: number | null, deadline: string | undefined) => ({
    ...baseTeam, id, title: id, deadline,
    score: total === null ? undefined : score(total, total >= 80 ? 'strong' : 'follow'),
  });
  it('keeps scored rows first, then unscored rows by deadline, and expired rows last', () => {
    const input = [
      row('unscored-no-deadline', null, undefined),
      row('expired-scored', 95, isoDay(-5)),
      row('unscored-later', null, isoDay(20)),
      row('low-score', 40, isoDay(3)),
      row('unscored-soon', null, isoDay(2)),
      row('high-score', 90, isoDay(30)),
    ];
    const order = filterOpportunities(input, { ...DEFAULT_FILTERS, sort: 'recommended' }).map((item) => item.id);
    expect(order).toEqual([
      'high-score', 'low-score', 'unscored-soon', 'unscored-later',
      'expired-scored', 'unscored-no-deadline',
    ]);
  });
});

describe('tabs', () => {
  it('moves the team timeline out of the tab row but keeps the local one in place', () => {
    expect(teamTabs()).toEqual(['team', 'personal', 'original', 'attachments', 'cases']);
    expect(privateTabs()).toEqual(['team', 'personal', 'attachments', 'timeline']);
  });
});

describe('buildChangeFeed', () => {
  const versionTender = {
    ...baseTeam,
    versions: [
      { version: 1, publishedAt: '2026-11-01T08:00:00.000Z', changedFields: [] },
      { version: 2, publishedAt: '2026-11-03T08:00:00.000Z', changedFields: [], changes: ['预算 300万→260万'] },
      { version: 3, publishedAt: '2026-11-04T08:00:00.000Z', changedFields: ['deadline'] },
    ],
  } as TenderDetail;
  const timeline: TenderTimelineItem[] = [
    { id: 'e1', kind: 'published', occurredAt: '2026-11-01T09:00:00.000Z', title: '发布' },
    { id: 'e2', kind: 'correction', occurredAt: '2026-11-02T09:00:00.000Z', title: '修正', detail: '调整预算' },
    { id: 'e3', kind: 'claimed', occurredAt: '2026-11-04T09:00:00.000Z', title: '认领', actor: '李工' },
    { id: 'e4', kind: 'status', occurredAt: '2026-11-05T09:00:00.000Z', title: '状态', detail: 'following' },
    { id: 'e5', kind: 'mystery' as never, occurredAt: '2026-11-06T09:00:00.000Z', title: '看不懂' },
  ];

  it('renders platform sentences verbatim and keeps a version row with no diff', () => {
    const feed = buildChangeFeed(versionTender, []);
    // 从新到旧：打开详情先看到最近一次发布。
    expect(feed.map((entry) => entry.title)).toEqual(['公告版本 v3', '公告版本 v2', '公告版本 v1']);
    expect(feed[1].details).toEqual(['预算 300万→260万']);
    expect(feed[0].detail).toBe('字段有更新：截止时间');
    expect(feed[2].detail).toBeUndefined();
  });

  it('turns kinds into sentences and degrades unknown kinds to 其他动态', () => {
    const feed = buildChangeFeed(versionTender, timeline);
    const text = feed.map((entry) => `${entry.title} ${entry.detail ?? ''}`).join('\n');
    expect(text).toContain('公告发布');
    expect(text).toContain('修正');
    expect(text).toContain('调整预算');
    expect(text).toContain('李工');
    expect(text).toContain('跟进中');
    expect(text).toContain('其他动态');
    expect(text).not.toContain('看不懂');
    expect(text).not.toContain('{');
    expect(feed.some((entry) => entry.title === '其他动态')).toBe(true);
    for (const entry of feed) {
      expect(entry.hint).not.toBe('看不懂');
      expect(entry.detail).not.toBe('看不懂');
      if (entry.title === '其他动态') {
        expect(entry.hint === undefined || entry.hint === '其他动态').toBe(true);
        expect(entry.detail === undefined || entry.detail === '其他动态').toBe(true);
      }
    }
  });
});

describe('decisionOf · scoreUnavailable', () => {
  it('shows the platform reason verbatim and only offers a retry when allowed', () => {
    const retryable = decisionOf({ ...baseTeam, scoreUnavailable: { code: 'timeout', reason: '评分服务超时，可重算', retryable: true } });
    expect(retryable.verdict).toBe('unscored');
    expect(retryable.reasons).toEqual(['评分服务超时，可重算']);
    expect(retryable.retry).toBe(true);

    const pending = decisionOf({ ...baseTeam, scoreUnavailable: { code: 'pending', reason: '平台正在评分，请稍后查看', retryable: false } });
    expect(pending.label).toBe('平台正在评分');
    expect(pending.reasons).toEqual(['平台正在评分，请稍后查看']);
    expect(pending.retry).toBe(false);

    const permanent = decisionOf({ ...baseTeam, scoreUnavailable: { code: 'rubric_invalid', reason: '', retryable: false } });
    expect(permanent.retry).toBe(false);
    expect(permanent.reasons[0]).toBe('平台还没有评分结果');
  });

  it('never treats a real zero score as unscored, and prefers score over scoreUnavailable', () => {
    const zero = decisionOf({ ...baseTeam, score: score(0, 'reject') });
    expect(zero.verdict).toBe('skip');
    expect(zero.label).not.toContain('评分');
    const both = decisionOf({ ...baseTeam, score: score(88, 'strong'), scoreUnavailable: { code: 'timeout', reason: 'x', retryable: true } });
    expect(both.verdict).toBe('bid');
  });
});

describe('dimensionLabel prefers a recognized dimension name', () => {
  it('does not repeat the generic local-scoring reason as every dimension label', () => {
    expect(dimensionLabel('品类匹配', '本地规则评分')).toBe('品类匹配');
    expect(dimensionLabel('场景/客户', '本地规则评分')).toBe('场景/客户');
    expect(dimensionLabel('server_key', '平台理由')).toBe('平台理由');
  });
});

describe('private decision wording', () => {
  const privateScore = score(88, 'strong', { reasons: ['本地规则命中'] });

  it('allows only 可跟进 / 先观望 and never an imperative verdict', () => {
    const decision = decisionOf({ ...manual, budget: 480_000, deadline: isoDay(20), score: privateScore });
    expect(decision.label).toBe('可跟进');
    expect(decision.label).not.toMatch(/建议投标|建议放弃/);
    const weak = decisionOf({ ...manual, budget: 480_000, deadline: isoDay(20), score: score(40, 'reject') });
    expect(weak.label).toBe('先观望');
    expect(weak.label).not.toMatch(/建议投标|建议放弃/);
  });

  it('gives no tendency when the budget is missing', () => {
    const decision = decisionOf({ ...manual, deadline: isoDay(20), score: privateScore });
    expect(decision.verdict).toBe('insufficient');
    expect(decision.reasons.join('')).toContain('预算');
    expect(decision.label).not.toMatch(/可跟进|先观望/);
  });

  it('gives no tendency when the deadline is missing', () => {
    const decision = decisionOf({ ...manual, budget: 480_000, score: privateScore });
    expect(decision.verdict).toBe('insufficient');
    expect(decision.reasons.join('')).toContain('截止');
    expect(decision.label).not.toMatch(/可跟进|先观望/);
  });

  it('gives no tendency when both are missing', () => {
    const decision = decisionOf({ ...manual, score: privateScore });
    expect(decision.verdict).toBe('insufficient');
    expect(decision.reasons.join('')).toContain('预算');
    expect(decision.reasons.join('')).toContain('截止');
  });
});
