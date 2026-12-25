/**
 * 服务端 wire 形状 → 客户端类型。这里盯的是「老服务端不崩、新字段不丢、机器值不进人话层」。
 * 今天 client.ts 把 wire 值直接当类型返回，所以每条解码都要有反例（map、字符串、缺字段）。
 */
import { describe, expect, it } from 'vitest';
import { TenderRadarClient } from '../src/tender-radar/client.js';
import { createTenderRadarMockTransport } from '../src/tender-radar/mock.js';
import {
  normalizeDocument,
  normalizeSimilarCases,
  normalizeTender,
  normalizeTimeline,
  normalizeTimelineItem,
  normalizeVersion,
} from '../src/tender-radar/normalize.js';

describe('normalizeTender', () => {
  it('accepts a numeric budget and collects platform facts into one object', () => {
    const tender = normalizeTender({
      id: 'T1', title: '直饮水采购', budget: 800_000,
      bidNo: 'ZB-2026-001', bidMethod: '公开招标', agencyName: '某代理机构',
      signupDeadline: '2026-12-10', categoryNames: ['直饮水', '开水器'], brandNames: ['A.O.'],
      hasBidFile: true, summary: '平台摘要',
      winnerNames: ['甲公司', '乙公司'], winnerMoneys: [100, { amount: 200, currency: 'CNY' }],
    });
    expect(tender.budget).toEqual({ amount: 800_000, currency: 'CNY' });
    expect(tender.facts).toEqual({
      bidNo: 'ZB-2026-001', bidMethod: '公开招标', agencyName: '某代理机构',
      signupDeadline: '2026-12-10', categoryNames: ['直饮水', '开水器'], brandNames: ['A.O.'],
      hasBidFile: true, summary: '平台摘要',
      awards: [
        { winnerName: '甲公司', money: { amount: 100, currency: 'CNY' } },
        { winnerName: '乙公司', money: { amount: 200, currency: 'CNY' } },
      ],
    });
    // wire 顶层键只活在 facts 里，不让类型假装 Tender 有这些字段。
    expect(tender).not.toHaveProperty('bidNo');
    expect(tender).not.toHaveProperty('winnerNames');
  });

  it('never invents a winner name and pairs only where both sides exist', () => {
    const namesOnly = normalizeTender({ winnerNames: ['甲', '乙', '丙'], winnerMoneys: [1] });
    expect(namesOnly.facts?.awards?.map((award) => award.winnerName)).toEqual(['甲', '乙', '丙']);
    expect(namesOnly.facts?.awards?.[0].money).toEqual({ amount: 1, currency: 'CNY' });
    expect(namesOnly.facts?.awards?.[1].money).toBeUndefined();
    expect(namesOnly.facts?.awards?.[2].money).toBeUndefined();

    // 只有金额、没有名字：宁可不要，也不补空名。
    expect(normalizeTender({ winnerMoneys: [1, 2] }).facts).toBeUndefined();
    expect(normalizeTender({ winnerNames: ['', '乙'], winnerMoneys: [1, 2] }).facts?.awards)
      .toEqual([{ winnerName: '乙', money: { amount: 2, currency: 'CNY' } }]);
  });

  it('keeps an old server working when it sends no facts at all', () => {
    const tender = normalizeTender({ id: 'old', title: '旧服务端', budget: { amount: 1, currency: 'CNY' } });
    expect(tender.facts).toBeUndefined();
    expect(tender.budget).toEqual({ amount: 1, currency: 'CNY' });
    expect(() => normalizeTender(null)).not.toThrow();
    expect(normalizeTender(undefined).facts).toBeUndefined();
  });

  it('decodes versions with the array and the map shape differently', () => {
    const arrayForm = normalizeVersion({ version: 2, publishedAt: '2026-11-01', change_fields: ['budget', 'deadline'] });
    expect(arrayForm.changedFields).toEqual(['budget', 'deadline']);
    expect(arrayForm.changes).toBeUndefined();

    const mapForm = normalizeVersion({ version: 1, publishedAt: '2026-11-02', change_fields: { budget: true, deadline: true, title: false } });
    // 老 map 形状只保留“哪些字段动过”，不把值搬进渲染层。
    expect(mapForm.changedFields).toEqual(['budget', 'deadline']);
    expect(mapForm.changes).toBeUndefined();

    const tender = normalizeTender({ versions: [
      { version: 1, published_at: '2026-11-01', change_fields: [] },
      { version: 2, publishedAt: '2026-11-02', change_fields: { budget: true } },
    ] });
    expect(tender.versions?.[0]).toMatchObject({ changedFields: [] });
    expect(tender.versions?.[1]).toMatchObject({ changedFields: ['budget'] });
  });

  it('keeps platform sentences verbatim and keeps an empty array as its own fact', () => {
    const notes = normalizeVersion({ version: 3, publishedAt: '2026-11-03', changes: ['预算 300万→260万', ' 截止时间 12-01→12-05 ', ''] });
    expect(notes.changes).toEqual(['预算 300万→260万', '截止时间 12-01→12-05']);
    expect(notes.changedFields).toEqual([]);

    // 空数组表示平台确实比过且没有差异，不能折成“字段缺失”。
    expect(normalizeVersion({ version: 3, publishedAt: '2026-11-03', changes: [] }).changes).toEqual([]);
    // 非数组（老服务端什么都没发）保持 undefined。
    expect(normalizeVersion({ version: 3, publishedAt: '2026-11-03' }).changes).toBeUndefined();
  });
});

describe('normalizeTimelineItem', () => {
  const base = { id: 'e1', kind: 'analysis', occurredAt: '2026-11-27T08:00:00.000Z', title: '生成团队详评' };

  it('keeps a machine status word as a status field instead of dropping it', () => {
    for (const detail of ['succeeded', 'queued', 'running', 'failed', 'cancelled']) {
      const item = normalizeTimelineItem({ ...base, detail });
      expect(item).toMatchObject({ id: 'e1', title: '生成团队详评', status: detail });
      // 状态词是机器事实，不是人话：不当 detail 印出来。
      expect(item?.detail).toBeUndefined();
    }
  });

  it('keeps a JSON row and decodes it instead of dropping the whole event', () => {
    // 真机 84 条 detail:"[]"：平台比过、没有差异 —— 事件本身必须留着。
    expect(normalizeTimelineItem({ ...base, detail: '[]' })).toMatchObject({ id: 'e1', changes: [] });
    expect(normalizeTimelineItem({ ...base, detail: [] })).toMatchObject({ id: 'e1', changes: [] });
    const map = normalizeTimelineItem({ ...base, kind: 'correction', title: '版本 v2', detail: '{"deadline":true,"summary":false}' });
    expect(map?.changedFields).toEqual(['deadline']);
    expect(map?.version).toBe(2);
    const staged = normalizeTimelineItem({ ...base, detail: '{"stage":"reading","progress":70}' });
    expect(staged).toMatchObject({ id: 'e1' });
    expect(staged?.detail).toBeUndefined();
    expect(staged?.changedFields).toBeUndefined();
  });

  it('reads the platform changes array even when it is empty', () => {
    expect(normalizeTimelineItem({ ...base, kind: 'published', title: '版本 v1', detail: '[]', changes: [] }))
      .toMatchObject({ changes: [], version: 1 });
    expect(normalizeTimelineItem({ ...base, kind: 'correction', title: '版本 v2', changes: ['预算 300万→260万'] }))
      .toMatchObject({ changes: ['预算 300万→260万'], version: 2 });
  });

  it('keeps human text and degrades missing/unknown titles to 其他动态', () => {
    expect(normalizeTimelineItem({ ...base, detail: '张工认领了这条商机' })?.detail).toBe('张工认领了这条商机');
    expect(normalizeTimelineItem({ ...base, kind: 'unknown-kind' }))?.toMatchObject({ kind: 'unknown-kind', title: '其他动态' });
    expect(normalizeTimelineItem({ ...base, title: '  ' })).toMatchObject({ id: 'e1', kind: 'analysis', title: '其他动态' });
    expect(normalizeTimelineItem({ id: 'u1', kind: 'mystery-kind', title: '未来事件' })).toMatchObject({ id: 'u1', kind: 'mystery-kind', title: '其他动态' });
    expect(JSON.stringify(normalizeTimelineItem({ id: 'u1', kind: 'mystery-kind', title: '未来事件' }))).not.toContain('未来事件');
    expect(normalizeTimelineItem(null)).toBeNull();
  });

  it('normalizes a whole list and tolerates a non-array payload', () => {
    expect(normalizeTimeline([{ ...base }, { ...base, id: 'e2', detail: 'succeeded' }])).toHaveLength(2);
    expect(normalizeTimeline([{ ...base }, { ...base, title: '重复 id 第二条' }])).toHaveLength(1);
    expect(normalizeTimeline({ items: [] })).toEqual([]);
    expect(normalizeTimeline(null)).toEqual([]);
  });

  it('gives P2 new kinds fixed title fallbacks without dropping the event', () => {
    expect(normalizeTimelineItem({ id: 'audit-1', kind: 'stage_changed', occurredAt: '2026-12-25T00:00:00Z' }))
      .toMatchObject({ id: 'audit-1', kind: 'stage_changed', title: '阶段变更' });
    expect(normalizeTimelineItem({ id: 'audit-2', kind: 'stage_changed', occurredAt: '2026-12-25T00:00:00Z', payload: { rollback: true } }))
      .toMatchObject({ id: 'audit-2', title: '阶段回退' });
    expect(normalizeTimelineItem({ id: 'audit-3', kind: 'opportunity_archived', occurredAt: '2026-12-25T00:00:00Z' }))
      .toMatchObject({ id: 'audit-3', title: '商机归档' });
    expect(normalizeTimelineItem({ id: 'audit-4', kind: 'opportunity_unarchived', occurredAt: '2026-12-25T00:00:00Z' }))
      .toMatchObject({ id: 'audit-4', title: '商机恢复' });
    expect(normalizeTimelineItem({ id: 'audit-5', kind: 'account_linked', occurredAt: '2026-12-25T00:00:00Z' }))
      .toMatchObject({ id: 'audit-5', title: '关联客户' });
    expect(normalizeTimelineItem({ id: 'x', kind: '' })).toBeNull();
    expect(normalizeTimelineItem({ id: 'y', kind: 'brand-new', occurredAt: '2026-12-25T00:00:00Z' }))
      .toMatchObject({ id: 'y', kind: 'brand-new', title: '其他动态' });
  });
});

describe('normalizeDocument / normalizeSimilarCases', () => {
  it('keeps pages and the document source', () => {
    const document = normalizeDocument({
      tenderId: 'T1', pages: [{ page: 1, text: '正文' }],
      status: 'outdated', contentGaps: [{ source: 'announcement', ord: 3 }],
      source: { kind: 'archived', name: '归档原文', url: 'https://example.invalid/doc', fetchedAt: '2026-11-01' },
    });
    expect(document.pages).toEqual([{ page: 1, text: '正文' }]);
    expect(document.status).toBe('outdated');
    expect(document.contentGaps).toHaveLength(1);
    // 缺口归属（attachmentId）原样透传：客户端靠它把标记画进对应附件组。
    expect(normalizeDocument({ contentGaps: [{ source: 'attachment', attachmentId: 'a1', ord: 7 }] }).contentGaps)
      .toEqual([{ source: 'attachment', attachmentId: 'a1', ord: 7 }]);
    expect(document.source).toEqual({ kind: 'archived', name: '归档原文', url: 'https://example.invalid/doc', fetchedAt: '2026-11-01' });
    // 未知 status 不臆测成 ok/missing；空数组是“比过、没缺口”的事实，保留成 []。
    expect(normalizeDocument({ status: 'weird', contentGaps: [] }).status).toBeUndefined();
    expect(normalizeDocument({ contentGaps: [] }).contentGaps).toEqual([]);
    expect(normalizeDocument({}).contentGaps).toBeUndefined();
    // 未知 kind 不臆测成 archived/evidence。
    expect(normalizeDocument({ source: { kind: 'other' } }).source).toBeUndefined();
    expect(normalizeDocument({ pages: 'bad' }).pages).toEqual([]);
  });

  it('keeps pagesWithoutText on attachments only, and keeps it missing when it is missing', () => {
    // 页级缺口：数组（含 `[]`）原样透传，公告 / attachment_text 不带分页概念所以不认，
    // 字段缺失就让它缺失（客户端据此什么都不说，不拿 pageCount 相减兜底）。
    const keep = (page: Record<string, unknown>) => normalizeDocument({ pages: [page] }).pages[0];
    expect(keep({ page: 1, text: '正文', source: 'attachment', attachmentId: 'a1', pageCount: 3, pagesWithoutText: [3] }))
      .toEqual({ page: 1, text: '正文', source: 'attachment', attachmentId: 'a1', pageCount: 3, pagesWithoutText: [3] });
    expect(keep({ page: 1, text: '正文', source: 'attachment', attachmentId: 'a1', pageCount: 3, pagesWithoutText: [] })?.pagesWithoutText)
      .toEqual([]);
    expect(keep({ page: 1, text: '正文', source: 'attachment', attachmentId: 'a1', pageCount: 3 })?.pagesWithoutText)
      .toBeUndefined();
    expect(keep({ page: 0, text: '公告', source: 'announcement', paragraph: 1, pagesWithoutText: [2] })?.pagesWithoutText)
      .toBeUndefined();
  });

  it('keeps the attachment pageCount and displayName the platform sends', () => {
    // 附件行上的平台元数据（附件 N（M 页）与识别名）一直透传，只是类型里漏了两个字段。
    const detail = normalizeTender({
      id: 'T1', title: '标题', attachments: [
        { id: 'a1', name: 'hash.pdf', contentType: 'application/pdf', parseStatus: 'parsed', pageCount: 4, displayName: '评分办法' },
      ],
    });
    expect(detail.attachments).toEqual([
      { id: 'a1', name: 'hash.pdf', contentType: 'application/pdf', parseStatus: 'parsed', pageCount: 4, displayName: '评分办法' },
    ]);
  });

  it('normalizes §14.3 attachment parse status and failure reasons without rewriting legacy rows', () => {
    const base = {
      id: 'T1', title: '标题', kind: 'announcement', buyer: '采购人', region: '广州', category: '直饮水',
      publishedAt: '2026-12-01', updatedAt: '2026-12-01', version: 1, sources: [], summary: '',
      hasDetail: true, privacy: 'team', versions: [],
    };
    const rows = [
      ['timeout', 'failed', 0],
      ['unsupported', 'failed', 0],
      ['download_failed', 'failed', 0],
      ['corrupt', 'failed', 3],
      ['no_text_layer', 'no_text_layer', 5],
    ] as const;
    const detail = normalizeTender({
      ...base,
      attachments: rows.map(([reason, parseStatus, pageCount], index) => ({
        id: `a${index}`, name: `${index}.pdf`, contentType: 'application/pdf', parseStatus, parseFailureReason: reason, pageCount,
      })),
    });
    expect(detail.attachments).toEqual(rows.map(([reason, parseStatus, pageCount], index) => ({
      id: `a${index}`, name: `${index}.pdf`, contentType: 'application/pdf', parseStatus, parseFailureReason: reason, pageCount,
    })));

    const mixed = normalizeTender({
      ...base,
      attachments: [
        { id: 'legacy', name: '旧.pdf', contentType: 'application/pdf', parseStatus: 'failed' },
        { id: 'unknown', name: '新.pdf', contentType: 'application/pdf', parseStatus: 'failed', parseFailureReason: 'future_reason', pageCount: 0 },
        { id: 'blank', name: '空.pdf', contentType: 'application/pdf', parseStatus: 'parsed', parseFailureReason: '', pageCount: -1 },
        { id: 'future-status', name: '未来.pdf', contentType: 'application/pdf', parseStatus: 'some_new_status' },
      ],
    });
    expect(mixed.attachments[0]).toEqual({ id: 'legacy', name: '旧.pdf', contentType: 'application/pdf', parseStatus: 'failed' });
    expect(mixed.attachments[0]).not.toHaveProperty('parseFailureReason');
    expect(mixed.attachments[0]).not.toHaveProperty('pageCount');
    expect(mixed.attachments[1]?.parseFailureReason).toBeUndefined();
    expect(mixed.attachments[1]?.pageCount).toBe(0);
    expect(mixed.attachments[2]?.parseFailureReason).toBeUndefined();
    expect(mixed.attachments[2]?.pageCount).toBeUndefined();
    expect(mixed.attachments[3]).toMatchObject({ id: 'future-status', parseStatus: 'some_new_status' });
  });

  it('keeps attachment timeline payload fields including no_text_layer', () => {
    const item = normalizeTimelineItem({
      id: 'attachment-att-3', kind: 'attachment', occurredAt: '2026-12-15T10:00:00+08:00', title: '附件：投标文件.pdf',
      payload: { attachmentId: 'att-3', name: '投标文件.pdf', parseStatus: 'no_text_layer', pageCount: 5 },
    });
    expect(item?.payload).toEqual({ attachmentId: 'att-3', name: '投标文件.pdf', parseStatus: 'no_text_layer', pageCount: 5 });
  });

  it('keeps similar-case award facts when the platform sends them', () => {
    const cases = normalizeSimilarCases([
      { id: 'c1', kind: 'award', title: '同类中标', similarity: 0.8, summary: '', winnerName: '甲公司', winnerMoney: 12_000, awardedAt: '2026-10-01' },
      { id: 'c2', kind: 'case', title: '旧案例', similarity: '0.5' },
      null,
    ]);
    expect(cases[0]).toMatchObject({ winnerName: '甲公司', winnerMoney: { amount: 12_000, currency: 'CNY' }, awardedAt: '2026-10-01' });
    expect(cases[1]).toMatchObject({ id: 'c2', similarity: 0.5 });
    expect(cases).toHaveLength(2);
  });
});

describe('demo fixture · 12 opportunities decode end to end', () => {
  const client = () => new TenderRadarClient({ transport: createTenderRadarMockTransport() });

  it('mixes scored/unscored rows and near/far deadlines', async () => {
    const list = await client().listTenders();
    expect(list.items).toHaveLength(15);
    expect(list.items.filter((item) => item.score).length).toBeGreaterThan(0);
    expect(list.items.filter((item) => !item.score).length).toBeGreaterThan(0);
    const days = list.items.map((item) => {
      if (!item.deadline) return null;
      const [year, month, day] = item.deadline.split('-').map(Number);
      const today = new Date();
      return Math.round((new Date(year!, month! - 1, day!).getTime() - new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) / 86_400_000);
    });
    expect(days.filter((left) => left !== null && left >= 0 && left <= 3).length).toBe(3);
    expect(days.some((left) => left !== null && left > 20)).toBe(true);
  });

  it('has both unavailable shapes plus a real zero score', async () => {
    const rows = await client().listTenders();
    const retryable = rows.items.find((item) => item.id === 'demo-tender-013');
    const pending = rows.items.find((item) => item.id === 'demo-tender-014');
    const zero = rows.items.find((item) => item.id === 'demo-tender-015');
    expect(retryable?.scoreUnavailable).toEqual({ code: 'timeout', reason: '评分服务超时，可重新评分', retryable: true });
    expect(retryable?.score).toBeUndefined();
    expect(pending?.scoreUnavailable).toEqual({ code: 'pending', reason: '平台正在评分，请稍后查看', retryable: false });
    expect(pending?.score).toBeUndefined();
    expect(zero?.score).toMatchObject({ total: 0, band: 'reject' });
    expect(zero?.scoreUnavailable).toBeUndefined();
  });

  it('keeps the legacy map shape as field names without inventing values', async () => {
    const arrayForm = await client().getTender('demo-tender-001');
    const mapForm = await client().getTender('demo-tender-003');
    expect(arrayForm.versions[0]).toMatchObject({ changedFields: [] });
    expect(arrayForm.versions[0].changes).toBeUndefined();
    expect(mapForm.versions[1]?.changedFields).toEqual(['budget', 'deadline']);
    expect(mapForm.versions[1]?.changes).toBeUndefined();
  });

  it('keeps every demo event and never prints raw status words / JSON', async () => {
    const withFacts = await client().getTender('demo-tender-001');
    expect(withFacts.facts).toMatchObject({ bidNo: 'DEMO-ZB-2026-001', bidMethod: '公开招标', hasBidFile: true });
    const timeline = await client().getTenderTimeline('demo-tender-002');
    // 5 条平台事件一条都不丢（旧实现把 JSON detail 的那条整条吐掉了）。
    expect(timeline).toHaveLength(5);
    // 状态词进 status 字段，不当人话印出来。
    expect(timeline.some((item) => item.detail === 'succeeded')).toBe(false);
    expect(timeline.find((item) => item.kind === 'analysis')?.status).toBe('succeeded');
    // 对象形状的 detail 只留字段名，不留值也不留原始 JSON。
    expect(timeline.find((item) => item.kind === 'correction')?.changedFields).toEqual(['budget']);
    expect(JSON.stringify(timeline)).not.toContain('stage');
    expect(JSON.stringify(timeline)).not.toContain('\"budget\":true');
  });

  it('has an opportunity with no original pages and no attachments', async () => {
    const document = await client().getTenderDocument('demo-tender-006');
    expect(document.pages).toEqual([]);
    expect((await client().getTender('demo-tender-006')).attachments).toEqual([]);
    expect(await client().getSimilarCases('demo-tender-006')).toEqual([]);
  });
});

describe('scoreUnavailable · 状态与评分互斥', () => {
  it('drops scoreUnavailable whenever a real score is present', () => {
    const both = normalizeTender({
      id: 'T1',
      score: { total: 0, band: 'reject', type: 'quick', confidence: 'high', dimensions: [], reasons: [], risks: [], blockers: [], rubricVersion: 'v', modelVersion: 'v' },
      scoreUnavailable: { code: 'timeout', reason: '评分服务超时', retryable: true },
    });
    expect(both.score?.band).toBe('reject');
    expect(both.scoreUnavailable).toBeUndefined();
  });

  it('keeps a well-formed unavailable reason and rejects an unknown code', () => {
    const decoded = normalizeTender({ scoreUnavailable: { code: 'pending', reason: '平台正在评分', retryable: false } });
    expect(decoded.scoreUnavailable).toEqual({ code: 'pending', reason: '平台正在评分', retryable: false });
    expect(normalizeTender({ scoreUnavailable: { code: 'unknown', reason: 'x', retryable: true } }).scoreUnavailable).toBeUndefined();
    expect(normalizeTender({ scoreUnavailable: { code: 'timeout', retryable: 'yes' } }).scoreUnavailable).toBeUndefined();
  });
});

describe('DocumentPage wire fields (Wave 3 type only)', () => {
  it('keeps array order, repeated page 0 rows and the optional source fields', () => {
    const document = normalizeDocument({
      tenderId: 'T1',
      pages: [
        { page: 0, text: '公告第一段' },
        { page: 0, text: '公告第二段', source: 'announcement', paragraph: 2 },
        { page: 1, text: '附件第 1 页', source: 'attachment', attachmentId: 'a1', pageCount: 3 },
        { page: 1, text: '另一个附件', source: 'attachment', attachmentId: 'a2' },
        { page: 0, text: '附件文字层', source: 'attachment_text', attachmentId: 'a3', displayName: '需求.pdf', ord: 7 },
      ],
    });
    expect(document.pages.map((page) => page.text)).toEqual(['公告第一段', '公告第二段', '附件第 1 页', '另一个附件', '附件文字层']);
    expect(document.pages.map((page) => page.page)).toEqual([0, 0, 1, 1, 0]);
    expect(document.pages[1]).toMatchObject({ source: 'announcement', paragraph: 2 });
    expect(document.pages[2]).toMatchObject({ source: 'attachment', attachmentId: 'a1', pageCount: 3 });
    expect(document.pages[4]).toMatchObject({ source: 'attachment_text', displayName: '需求.pdf', ord: 7 });
    expect(document.pages[2]).not.toHaveProperty('attachmentName');
    expect(document.pages[0]).not.toHaveProperty('source');
  });
});

describe('fixture invariant · total === sum(dimensions)', () => {
  const client = () => new TenderRadarClient({ transport: createTenderRadarMockTransport() });
  it('never ships a self-contradictory score row', async () => {
    const list = await client().listTenders();
    const scored = list.items.filter((item) => item.score);
    expect(scored.length).toBeGreaterThan(0);
    for (const item of scored) {
      const score = item.score!;
      const sum = (score.dimensions ?? []).reduce((total, dimension) => total + dimension.score, 0);
      expect({ id: item.id, total: score.total, sum }).toEqual({ id: item.id, total: sum, sum });
    }
  });
});
