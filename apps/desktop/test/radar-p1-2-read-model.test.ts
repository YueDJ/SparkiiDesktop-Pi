import { describe, expect, it } from 'vitest';
import type { Tender, TenderTimelineItem } from '@sparkii/connectors';
import {
  DEFAULT_FILTERS, applyLifecycleFilter, archiveReasonLabel, buildChangeFeed, buildTenderListQuery,
  deadlineWithinHalfOpen, filterOpportunities, formatArchiveDate, formatArchiveDateTime, isServerSearchFilters,
  type Filters, type Opportunity,
} from '../agents/tender-radar/surface/model.js';

const team = (id: string, over: Record<string, unknown> = {}): Opportunity => ({
  id, title: id, kind: 'announcement', buyer: '采购单位', region: '深圳', category: '直饮水',
  publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-02T00:00:00+08:00',
  version: 1, revision: 1, archiveState: 'active', archivedAt: null, archiveReason: null,
  sources: [], summary: '', hasDetail: false, privacy: 'team', ...over,
} as unknown as Tender);

const manual: Opportunity = {
  kind: 'private', id: 'M-1', title: '手动商机', region: '深圳', category: '直饮水',
  createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', attachments: [], timeline: [],
};

const filters = (over: Partial<Filters> = {}): Filters => ({ ...DEFAULT_FILTERS, ...over });

describe('P1-2 query builder (contract table 3.1-A, opaque cursor)', () => {
  it('legacy / lifecycle=false never sends archiveState/buyer/deadlineFrom/deadlineTo', () => {
    const q = buildTenderListQuery(filters({
      q: '净水', buyer: '采购单位', deadlineFrom: '2027-01-01', deadlineTo: '2027-01-31',
      lifecycle: 'archived', category: '直饮水', status: 'following', hasDetail: true, scope: 'private',
    }), { lifecycleEnabled: false, search: true, limit: 50, cursor: 'o:1' });
    expect(q).toEqual({ limit: 50, cursor: 'o:1' });
    expect(q).not.toHaveProperty('archiveState');
    expect(q).not.toHaveProperty('buyer');
    expect(q).not.toHaveProperty('deadlineFrom');
    expect(q).not.toHaveProperty('deadlineTo');
  });

  it('lifecycle default cache view sends only limit + archiveState (never search params)', () => {
    const q = buildTenderListQuery(filters({ q: 'ignored-in-cache-view', buyer: 'ignored' }), {
      lifecycleEnabled: true, search: false, limit: 100,
    });
    expect(q).toEqual({ limit: 100, archiveState: 'active' });
  });

  it('server search sends q/buyer/deadlineFrom/deadlineTo/archiveState/limit and never desktop-only band/urgent/sort', () => {
    const q = buildTenderListQuery(filters({
      q: ' 净水 ', buyer: ' 采购单位 ', deadlineFrom: '2027-01-01', deadlineTo: '2027-01-10',
      category: '直饮水', region: '深圳', status: 'following', hasDetail: true, lifecycle: 'archived',
      band: 'strong', urgent: true,
    }), { lifecycleEnabled: true, search: true, limit: 50 });
    expect(q).toEqual({
      limit: 50, archiveState: 'archived', q: '净水', buyer: '采购单位',
      deadlineFrom: '2027-01-01', deadlineTo: '2027-01-10',
      category: '直饮水', region: '深圳', status: 'following', hasDetail: true,
    });
    expect(q).not.toHaveProperty('band');
    expect(q).not.toHaveProperty('urgent');
    expect(q).not.toHaveProperty('sort');
    expect(q).not.toHaveProperty('scope');
    // Dates are sent verbatim (YYYY-MM-DD); never shifted to UTC/next day on the client.
    expect(q.deadlineTo).toBe('2027-01-10');
  });

  it('搜索态「我的」 maps to platform scope=mine; local-only viewed/ignored status is not sent', () => {
    expect(buildTenderListQuery(filters({ q: '净水', scope: 'private' }), { lifecycleEnabled: true, search: true }))
      .toMatchObject({ scope: 'mine', limit: 50 });
    expect(buildTenderListQuery(filters({ q: '净水', scope: 'team' }), { lifecycleEnabled: true, search: true }))
      .not.toHaveProperty('scope');
    expect(buildTenderListQuery(filters({ q: '净水', status: 'viewed' }), { lifecycleEnabled: true, search: true }))
      .not.toHaveProperty('status');
  });

  it('explicit archiveState=active is still sent in search state (platform decides offset vs keyset)', () => {
    const q = buildTenderListQuery(filters({ q: '净水', lifecycle: 'active' }), { lifecycleEnabled: true, search: true });
    expect(q.archiveState).toBe('active');
    expect(isServerSearchFilters(filters({ q: '净水', lifecycle: 'active' }))).toBe(true);
  });

  it('passes an opaque cursor through unchanged and resets when filters change', () => {
    const q = buildTenderListQuery(filters({ q: '净水' }), { lifecycleEnabled: true, search: true, cursor: 'ks:eyJpZCI6MX0' });
    expect(q.cursor).toBe('ks:eyJpZCI6MX0');
    expect(q.limit).toBe(50);
  });
});

describe('P1-2 lifecycle/deadline filtering (negative assertions)', () => {
  const active = team('T-active');
  const archived = team('T-arch', { archiveState: 'archived', archivedAt: '2026-12-20T12:00:00+08:00', archiveReason: 'manual' });

  it('default active never mixes archived rows; archived never mixes active; all includes both', () => {
    expect(filterOpportunities([active, archived], filters()).map((item) => item.id)).toEqual(['T-active']);
    expect(filterOpportunities([active, archived], filters({ lifecycle: 'archived' })).map((item) => item.id)).toEqual(['T-arch']);
    expect(filterOpportunities([active, archived], filters({ lifecycle: 'all' })).map((item) => item.id).sort()).toEqual(['T-active', 'T-arch']);
    // Private manual rows are never part of the archived view.
    expect(filterOpportunities([active, archived, manual], filters({ lifecycle: 'archived' })).map((item) => item.id)).toEqual(['T-arch']);
    expect(applyLifecycleFilter([active, archived], 'archived').map((item) => item.id)).toEqual(['T-arch']);
    expect(applyLifecycleFilter([active, archived], 'active').map((item) => item.id)).toEqual(['T-active']);
  });

  it('deadlineTo is half-open [from, to): to date included, next day 00:00 excluded', () => {
    expect(deadlineWithinHalfOpen('2027-01-10T00:00:00+08:00', '2027-01-01', '2027-01-10')).toBe(true);
    expect(deadlineWithinHalfOpen('2027-01-10T23:59:59+08:00', '2027-01-01', '2027-01-10')).toBe(true);
    expect(deadlineWithinHalfOpen('2027-01-11T00:00:00+08:00', '2027-01-01', '2027-01-10')).toBe(false);
    expect(deadlineWithinHalfOpen('2026-12-31T23:59:59+08:00', '2027-01-01', '2027-01-10')).toBe(false);
    expect(deadlineWithinHalfOpen('2027-01-01T00:00:00+08:00', '2027-01-01', '2027-01-10')).toBe(true);
    expect(deadlineWithinHalfOpen(undefined, '2027-01-01', '2027-01-10')).toBe(false);
    const rows = [
      team('T-boundary', { deadline: '2027-01-10T23:59:59+08:00' }),
      team('T-next', { deadline: '2027-01-11T00:00:00+08:00' }),
      team('T-from', { deadline: '2027-01-01T00:00:00+08:00' }),
    ];
    expect(filterOpportunities(rows, filters({ deadlineFrom: '2027-01-01', deadlineTo: '2027-01-10' })).map((row) => row.id).sort())
      .toEqual(['T-boundary', 'T-from']);
  });

  it('deadline half-open handles Z and non-+08 offsets by timestamp offset instead of comparing UTC date prefix', () => {
    expect(deadlineWithinHalfOpen('2027-01-10T23:30:00Z', '2027-01-01', '2027-01-10')).toBe(true);
    expect(deadlineWithinHalfOpen('2027-01-11T00:00:00Z', '2027-01-01', '2027-01-10')).toBe(false);
    expect(deadlineWithinHalfOpen('2027-01-10T23:30:00-05:00', '2027-01-10', '2027-01-10')).toBe(true);
    expect(deadlineWithinHalfOpen('2027-01-11T00:30:00-05:00', '2027-01-10', '2027-01-10')).toBe(false);
    expect(deadlineWithinHalfOpen('2027-01-01T00:00:00-05:00', '2027-01-01', '2027-01-10')).toBe(true);
    expect(deadlineWithinHalfOpen('2026-12-31T23:59:59-05:00', '2027-01-01', '2027-01-10')).toBe(false);
    const rows = [
      team('T-z-edge', { deadline: '2027-01-10T23:30:00Z' }),
      team('T-z-next', { deadline: '2027-01-11T00:00:00Z' }),
    ];
    expect(filterOpportunities(rows, filters({ deadlineTo: '2027-01-10' })).map((row) => row.id)).toEqual(['T-z-edge']);
  });

  it('buyer filter is a contains match and q remains local in cache mode', () => {
    const rows = [team('A', { buyer: '深圳市水务局' }), team('B', { buyer: '广州市水务局' })];
    expect(filterOpportunities(rows, filters({ buyer: '深圳' })).map((row) => row.id)).toEqual(['A']);
    expect(filterOpportunities(rows, filters({ q: '广州' })).map((row) => row.id)).toEqual(['B']);
  });

  it('archive copy maps platform reasons only; missing reason never invents one', () => {
    expect(archiveReasonLabel('deadline_passed')).toBe('截止已过（自动归档）');
    expect(archiveReasonLabel('manual')).toBe('管理员归档');
    expect(archiveReasonLabel(null)).toBe('平台未说明归档原因');
    expect(archiveReasonLabel('other')).toBe('平台未说明归档原因');
    expect(formatArchiveDate('2026-12-20T12:00:00+08:00')).toMatch(/^2026-12-(20|19)$/);
    expect(formatArchiveDateTime('2026-12-20T12:00:00+08:00')).toMatch(/^2026-12-(20|19) \d{2}:\d{2}$/);
  });
});

describe('P1-2 timeline new kinds, deleted annotation payload and unknown kind degrade', () => {
  const item = team('T-1');
  const event = (over: Partial<TenderTimelineItem> & { id: string; kind: string }): TenderTimelineItem => ({
    occurredAt: '2026-12-20T10:00:00+08:00', title: '平台标题', ...over,
  } as TenderTimelineItem);

  it('keeps event ids unchanged and renders annotation deleted/edited, feedback, export, attachment, archive, release, shared', () => {
    const entries = buildChangeFeed(item, [
      event({ id: 'annotation-del', kind: 'annotation', payload: { deleted: true, raw: 'RAW' }, actorName: '张三', detail: '已删批注正文', edited: true }),
      event({ id: 'annotation-edit', kind: 'annotation', actorName: '张三', detail: '批注正文', edited: true }),
      event({ id: 'feedback-1', kind: 'feedback', payload: { verdict: 'worthwhile' } }),
      event({ id: 'export-1', kind: 'export' }),
      event({ id: 'attachment-1', kind: 'attachment', payload: { superseded: true } }),
      event({ id: 'opportunity-archive-1', kind: 'archived', payload: { reason: 'manual' }, actorName: '李工' }),
      event({ id: 'opportunity-restore-1', kind: 'restored', payload: { reason: 'deadline_passed' } }),
      event({ id: 'claim-release-1', kind: 'released' }),
      event({ id: 'audit-share-1', kind: 'shared' }),
    ]);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    expect(byId.get('annotation-del')).toMatchObject({ title: '团队批注', tag: '已删除' });
    expect(byId.get('annotation-del')?.detail).toContain('张三');
    expect(byId.get('annotation-del')?.detail).toContain('已删批注正文');
    expect(byId.get('annotation-del')?.detail).not.toContain('RAW');
    expect(byId.get('annotation-edit')).toMatchObject({ title: '团队批注', tag: '已编辑' });
    expect(byId.get('annotation-edit')?.detail).toContain('张三');
    expect(byId.get('annotation-edit')?.detail).toContain('批注正文');
    expect(byId.get('feedback-1')).toMatchObject({ title: '详评反馈', detail: '值得' });
    expect(byId.get('export-1')).toMatchObject({ title: '导出简报' });
    expect(byId.get('attachment-1')).toMatchObject({ title: '附件更新', tag: '已替换' });
    expect(byId.get('opportunity-archive-1')?.title).toBe('商机已归档');
    expect(byId.get('opportunity-archive-1')?.detail).toContain('管理员归档');
    expect(byId.get('opportunity-archive-1')?.detail).toContain('李工');
    expect(byId.get('opportunity-restore-1')).toMatchObject({ title: '商机已恢复', detail: '截止已过（自动归档）' });
    expect(byId.get('claim-release-1')).toMatchObject({ title: '已取消认领' });
    expect(byId.get('audit-share-1')).toMatchObject({ title: '商机已共享' });
    // Event ids are opaque/stable keys: never rewritten.
    expect(entries.map((entry) => entry.id).sort()).toEqual([
      'annotation-del', 'annotation-edit', 'attachment-1', 'audit-share-1', 'claim-release-1',
      'export-1', 'feedback-1', 'opportunity-archive-1', 'opportunity-restore-1',
    ].sort());
  });

  it('unknown timeline kinds degrade to a neutral event instead of disappearing', () => {
    const entries = buildChangeFeed(item, [
      event({ id: 'future-1', kind: 'some_future_kind', title: '平台新事件', detail: '新细节', actorName: '王五', payload: { raw: 'RAW_PAYLOAD' } }),
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: 'future-1', title: '时间线事件' });
    expect(entries[0]?.detail).toContain('王五');
    expect(entries[0]?.detail).toContain('新细节');
    expect(entries[0]?.detail).not.toContain('RAW_PAYLOAD');
    expect(entries[0]?.detail).not.toContain('{');
  });
});
