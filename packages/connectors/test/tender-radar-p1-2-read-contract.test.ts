import { describe, expect, it } from 'vitest';
import {
  TenderRadarClient,
  buildTenderSearchQuery,
  hasTenderServerSearchCriteria,
  normalizeTender,
  normalizeTimelineItem,
  tenderSearchCursorKind,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '../src/tender-radar/index.js';

describe('P1-2 #46 server-search offset/keyset table', () => {
  it('old params / only q / explicit archiveState=active stay on offset; archived/all/buyer/deadlines switch to keyset', () => {
    expect(tenderSearchCursorKind({ archiveState: 'active' })).toBe('offset');
    expect(tenderSearchCursorKind({ archiveState: 'active', q: '医院' })).toBe('offset');
    expect(tenderSearchCursorKind({ archiveState: 'archived' })).toBe('keyset');
    expect(tenderSearchCursorKind({ archiveState: 'all' })).toBe('keyset');
    expect(tenderSearchCursorKind({ archiveState: 'active', buyer: '某采购人' })).toBe('keyset');
    expect(tenderSearchCursorKind({ archiveState: 'active', deadlineFrom: '2026-12-01' })).toBe('keyset');
    expect(tenderSearchCursorKind({ archiveState: 'active', deadlineTo: '2026-12-31' })).toBe('keyset');
  });

  it('builds the exact query: q title only, scope=mine only for 我的, dates stay YYYY-MM-DD, no band/urgent/syncToken', () => {
    // Only q (old parameters only): no P1 archiveState is injected unless explicitly requested.
    expect(buildTenderSearchQuery({ q: ' 医院 ', scope: 'all', category: 'all', region: 'all', status: 'viewed', hasDetail: false }))
      .toEqual({ limit: 50, q: '医院' });
    // Explicit archiveState=active stays on offset.
    const active = buildTenderSearchQuery({
      q: ' 医院 ', archiveState: 'active', scope: 'all', category: 'all', region: 'all',
      status: 'viewed', hasDetail: false, buyer: '', deadlineFrom: '', deadlineTo: '',
    });
    expect(active).toEqual({ limit: 50, archiveState: 'active', q: '医院' });
    expect(tenderSearchCursorKind(active)).toBe('offset');
    expect('band' in active).toBe(false);
    expect('urgent' in active).toBe(false);
    expect('syncToken' in active).toBe(false);

    // Per-bit lifecycle=false hides only archiveState, keeping buyer/deadline advanced filters.
    const lifecycleOff = buildTenderSearchQuery({
      q: 'x', archiveState: 'archived', buyer: '采购人', deadlineFrom: '2026-12-01', sendLifecycleState: false,
    });
    expect(lifecycleOff).toEqual({ limit: 50, q: 'x', buyer: '采购人', deadlineFrom: '2026-12-01' });
    expect(tenderSearchCursorKind(lifecycleOff)).toBe('keyset');
    // Legacy / capability-unknown: legacy=true omits every P1-only field.
    expect(buildTenderSearchQuery({ q: 'x', buyer: '采购人', deadlineFrom: '2026-12-01', legacy: true }))
      .toEqual({ limit: 50, q: 'x' });

    expect(buildTenderSearchQuery({ q: '医院', archiveState: 'active', scope: 'private' }).scope).toBe('mine');
    expect('scope' in buildTenderSearchQuery({ q: '医院', archiveState: 'active', scope: 'team' })).toBe(false);
    expect('scope' in buildTenderSearchQuery({ q: '医院', archiveState: 'active', scope: 'all' })).toBe(false);

    const dated = buildTenderSearchQuery({
      archiveState: 'active', buyer: ' 采购人 ', deadlineFrom: '2026-12-01', deadlineTo: '2026-12-31',
      status: 'won', hasDetail: true,
    });
    expect(dated).toEqual({
      limit: 50, archiveState: 'active', buyer: '采购人',
      deadlineFrom: '2026-12-01', deadlineTo: '2026-12-31', status: 'won', hasDetail: true,
    });
    expect(tenderSearchCursorKind(dated)).toBe('keyset');
  });

  it('never mixes offset and keyset cursors; missing cursorKind drops cursor; legacy never sends P1-only keys', () => {
    expect(buildTenderSearchQuery({ archiveState: 'active', q: 'x', cursor: 'o:50', cursorKind: 'offset' }).cursor).toBe('o:50');
    expect(buildTenderSearchQuery({ archiveState: 'active', q: 'x', cursor: 'o:50' }).cursor).toBeUndefined();
    expect(buildTenderSearchQuery({ archiveState: 'archived', cursor: 'o:50', cursorKind: 'offset' }).cursor).toBeUndefined();
    expect(buildTenderSearchQuery({ archiveState: 'archived', buyer: 'x', cursor: 'k:9', cursorKind: 'keyset' }).cursor).toBe('k:9');
    expect(buildTenderSearchQuery({ q: 'x', cursor: 'o:50', cursorKind: 'offset' }).cursor).toBe('o:50');

    const legacy = buildTenderSearchQuery({
      q: 'x', archiveState: 'archived', buyer: 'X', deadlineFrom: '2026-01-01', deadlineTo: '2026-02-01',
      scope: 'private', legacy: true,
    });
    expect(legacy).toEqual({ limit: 50, q: 'x', scope: 'mine' });
    expect(tenderSearchCursorKind({ legacy: true, archiveState: 'archived', buyer: 'x' })).toBe('offset');
  });

  it('separates server-search criteria from local-only band/urgent/lifecycle/scope', () => {
    expect(hasTenderServerSearchCriteria({ q: 'x' })).toBe(true);
    expect(hasTenderServerSearchCriteria({ buyer: 'x' })).toBe(true);
    expect(hasTenderServerSearchCriteria({ deadlineFrom: '2026-01-01' })).toBe(true);
    expect(hasTenderServerSearchCriteria({ hasDetail: true })).toBe(true);
    expect(hasTenderServerSearchCriteria({ status: 'won' })).toBe(true);
    expect(hasTenderServerSearchCriteria({ status: 'viewed' })).toBe(false);
    expect(hasTenderServerSearchCriteria({ archiveState: 'archived', scope: 'private' })).toBe(false);
    expect(hasTenderServerSearchCriteria({ category: 'all', region: 'all', hasDetail: false })).toBe(false);
  });
});

describe('P1-2 detail annotation read client', () => {
  it('GETs /v1/tenders/:id/annotations?limit&cursor and parses {items,page} envelope', async () => {
    const requests: TenderRadarTransportRequest[] = [];
    const client = new TenderRadarClient({
      maxRetries: 0,
      transport: {
        async request<T>(request: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> {
          requests.push(request);
          return {
            status: 200,
            headers: {},
            data: {
              items: [{
                id: 'ann_1', tenderId: 'T/1', authorId: 'u1', authorName: '张三', body: '第 1 条',
                visibility: 'team', createdAt: '2026-12-25T00:00:00+08:00', updatedAt: '2026-12-25T00:00:00+08:00',
                editedAt: null, source: 'platform', canEdit: true,
              }],
              page: { hasMore: true, cursor: 'c2' },
            } as unknown as T,
          };
        },
        subscribe() { throw new Error('not used'); },
      },
    });
    const page = await client.listAnnotations('T/1', { limit: 100, cursor: 'c1' });
    expect(requests[0]).toMatchObject({
      method: 'GET', path: '/v1/tenders/T%2F1/annotations', query: { limit: 100, cursor: 'c1' },
    });
    expect(page.items[0]).toMatchObject({ id: 'ann_1', authorName: '张三', body: '第 1 条', canEdit: true });
    expect(page.page).toEqual({ hasMore: true, cursor: 'c2' });
  });
});

describe('P1-2 #6 timeline normalize + #1/#38 legacy/annotation fields', () => {
  it('keeps new timeline kinds, exact ids, unknown kinds and payload.deleted=true', () => {
    const cases: Array<[string, string, Record<string, unknown>]> = [
      ['annotation', 'annotation-ann1', { deleted: true }],
      ['feedback', 'feedback-fb1', { verdict: 'worthwhile' }],
      ['export', 'export-ex1', {}],
      ['attachment', 'attachment-att1', {}],
      ['archived', 'audit-archive1', { archiveState: 'archived', archiveReason: 'manual' }],
      ['restored', 'audit-restore1', {}],
      ['released', 'claim-release-1', {}],
      ['shared', 'opportunity-shared-1', {}],
      ['brand-new-kind', 'future-event-1', {}],
    ];
    for (const [kind, id, payload] of cases) {
      const row = normalizeTimelineItem({
        id, kind, occurredAt: '2026-12-25T08:00:00+08:00', title: `事件 ${kind}`,
        edited: true, visibility: 'team', payload,
      });
      expect(row, kind).not.toBeNull();
      expect(row).toMatchObject({ id, kind, edited: true, visibility: 'team', payload });
    }
    // Old four id namespaces are consumed verbatim.
    for (const id of ['version-1', 'claim-1', 'job-1', 'followup-1']) {
      expect(normalizeTimelineItem({ id, kind: 'published', occurredAt: '2026-12-25T08:00:00+08:00', title: '发布' })?.id).toBe(id);
    }
    const deleted = normalizeTimelineItem({
      id: 'annotation-deleted', kind: 'annotation', occurredAt: '2026-12-25T08:00:00+08:00',
      title: '团队批注', payload: { deleted: true }, edited: false, visibility: 'team',
    });
    expect(deleted?.payload).toEqual({ deleted: true });
    expect(deleted?.edited).toBe(false);
  });

  it('old responses without P1 fields normalize without inventing values; annotationCount is dropped', () => {
    const legacy = normalizeTender({
      id: 'T-legacy', title: '旧服务端商机', kind: 'announcement', buyer: '采购人', region: '深圳',
      category: '直饮水', publishedAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
      version: 2, sources: [], summary: '', hasDetail: false, privacy: 'team',
      annotationCount: 7,
    });
    expect(legacy.version).toBe(2);
    expect(legacy.revision).toBeUndefined();
    expect(legacy.archiveState).toBeUndefined();
    expect(legacy.archivedAt).toBeUndefined();
    expect(legacy.archiveReason).toBeUndefined();
    expect('annotationCount' in (legacy as unknown as Record<string, unknown>)).toBe(false);
  });
});
