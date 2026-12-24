import { describe, expect, it } from 'vitest';
import {
  TenderRadarClient,
  TenderRadarError,
  formatIfMatch,
  isValidIfMatch,
  normalizeConflictCurrent,
  normalizeNewsDetail,
  normalizeNewsLegacy,
  normalizeNewsPage,
  normalizeTender,
  normalizeTenderDelta,
  normalizeTenderList,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '../src/tender-radar/index.js';

function ok<T>(data: T, status = 200, headers: Record<string, string> = {}): TenderRadarTransportResponse<T> {
  return { status, headers: { 'content-type': 'application/json', ...headers }, data };
}

function harness(handler: (request: TenderRadarTransportRequest, attempt: number) => Promise<TenderRadarTransportResponse<unknown>>) {
  const requests: TenderRadarTransportRequest[] = [];
  const transport: TenderRadarTransport = {
    request: async <T>(input: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> => {
      requests.push(input);
      return await handler(input, requests.length) as TenderRadarTransportResponse<T>;
    },
    subscribe: () => (async function* () {})() as AsyncIterable<never>,
  };
  const client = new TenderRadarClient({ transport, generateIdempotencyKey: () => 'generated-key', retryDelayMs: 1 });
  return { client, requests };
}

async function caught(promise: Promise<unknown>): Promise<TenderRadarError> {
  try {
    await promise;
    throw new Error('expected rejection');
  } catch (error) {
    expect(error).toBeInstanceOf(TenderRadarError);
    return error as TenderRadarError;
  }
}

const LIST_ITEM = {
  id: 'T-1', title: '商机', kind: 'announcement', buyer: '采购人', region: '深圳', category: '直饮水',
  publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-02T00:00:00+08:00', version: 3,
  sources: [], summary: '', hasDetail: false, privacy: 'team',
};

describe('P1-1b read field contracts (list/detail additive fields, deadline omission, no annotationCount)', () => {
  it('parses revision/contentVersion/attachmentsVersion/archive* on detail and keeps archiveOverride only there', () => {
    const detail = normalizeTender({
      ...LIST_ITEM,
      revision: 12, contentVersion: 3, attachmentsVersion: 0,
      archiveState: 'archived', archivedAt: '2026-12-20T00:00:00+08:00', archiveReason: 'deadline_passed',
      archiveOverride: true, annotationCount: 99, deadline: null,
      attachments: [],
    });
    expect(detail).toMatchObject({
      revision: 12, contentVersion: 3, attachmentsVersion: 0,
      archiveState: 'archived', archivedAt: '2026-12-20T00:00:00+08:00',
      archiveReason: 'deadline_passed', archiveOverride: true,
    });
    expect(detail).not.toHaveProperty('annotationCount');
    expect(detail.deadline).toBeUndefined();
    expect(detail).not.toHaveProperty('deadline');
  });

  it('list item parsing has no annotationCount and no detail-only archiveOverride; missing fields stay absent', () => {
    const items = normalizeTenderList({ items: [{
      ...LIST_ITEM, revision: 4, contentVersion: 3, attachmentsVersion: 2,
      archiveState: 'active', archivedAt: null, archiveReason: null, archiveOverride: true,
      annotationCount: 5, deadline: '   ',
    }, { ...LIST_ITEM, id: 'old' }] });
    expect(items[0]).toMatchObject({
      revision: 4, contentVersion: 3, attachmentsVersion: 2,
      archiveState: 'active', archivedAt: null, archiveReason: null,
    });
    expect(items[0]).not.toHaveProperty('annotationCount');
    expect(items[0]).not.toHaveProperty('archiveOverride');
    expect(items[0]).not.toHaveProperty('deadline');
    const legacy = items[1]!;
    for (const key of ['revision', 'contentVersion', 'attachmentsVersion', 'archiveState', 'archivedAt', 'archiveReason']) {
      expect(legacy, key).not.toHaveProperty(key);
    }
  });

  it('delta decoder keeps removed reasons (unknown fallback) and envelope fields', () => {
    const delta = normalizeTenderDelta({
      items: [{ ...LIST_ITEM, revision: 9 }],
      removed: [
        { id: 'T-del', reason: 'deleted', revision: 10 },
        { id: 'T-ex', reason: 'excluded', revision: 11 },
        { id: 'T-arch', reason: 'archived', revision: 12 },
        { id: 'T-un', reason: 'unarchived', revision: 13 },
        { id: 'T-rej', reason: 'band_reject', revision: 14 },
        { id: 'T-new', reason: 'something_new', revision: 15 },
      ],
      nextCursor: 'cursor-1',
      hasMore: true,
      syncToken: null,
    });
    expect(delta.items).toHaveLength(1);
    expect(delta.items[0]?.revision).toBe(9);
    expect(delta.removed.map((entry) => entry.reason)).toEqual([
      'deleted', 'excluded', 'archived', 'unarchived', 'band_reject', 'unknown',
    ]);
    expect(delta).toMatchObject({ nextCursor: 'cursor-1', hasMore: true, syncToken: null });
  });
});

describe('P1-1b news read path (legacy array vs parameterized page/detail, no private snapshot keys)', () => {
  const OLD = {
    id: 'N-1', category: 'policy', title: '标题', summary: '摘要', url: 'https://example.invalid/n1',
    publishedAt: '2026-12-01T00:00:00+08:00', source: '来源',
  };
  const NEW = {
    ...OLD, kind: 'policy', issuer: '发布方', channel: 'web', effectiveFrom: '2026-12-01T00:00:00+08:00',
    effectiveTo: null, revision: 7, snapshotKey: 'must-not-leak', rawSnapshot: '{"raw":true}', overrideJson: '{}',
  };

  it('no-arg legacy branch keeps top-level array and ONLY the old 7 fields (no additive fields)', async () => {
    expect(normalizeNewsLegacy([OLD]).map((item) => Object.keys(item).sort())).toEqual([
      ['category', 'id', 'publishedAt', 'source', 'summary', 'title', 'url'],
    ]);
    const { client, requests } = harness(async () => ok([NEW]));
    const legacy = await client.listNews();
    expect(legacy).toHaveLength(1);
    expect(Object.keys(legacy[0]!).sort()).toEqual(['category', 'id', 'publishedAt', 'source', 'summary', 'title', 'url']);
    expect(legacy[0]).not.toHaveProperty('kind');
    expect(legacy[0]).not.toHaveProperty('revision');
    expect(requests[0]?.query).toBeUndefined();
  });

  it('parameterized branch sends from/to/limit/cursor and parses {items,page} with additive fields (never snapshotKey/raw/overrideJson)', async () => {
    const { client, requests } = harness(async () => ok({ items: [NEW], page: { hasMore: true, cursor: 'c2' } }));
    const page = await client.listNewsPage({ from: '2026-01-01', to: '2026-02-01', limit: 2, cursor: 'c1' });
    expect(requests[0]?.query).toEqual({ from: '2026-01-01', to: '2026-02-01', limit: 2, cursor: 'c1' });
    expect(page.page).toEqual({ hasMore: true, cursor: 'c2' });
    // Empty query must not accidentally hit legacy array branch / parse as empty page.
    await expect(client.listNewsPage({})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(page.items[0]).toMatchObject({
      id: 'N-1', kind: 'policy', issuer: '发布方', channel: 'web', revision: 7,
    });
    for (const forbidden of ['snapshotKey', 'rawSnapshot', 'overrideJson']) {
      expect(page.items[0]).not.toHaveProperty(forbidden);
      expect(JSON.stringify(page)).not.toContain(forbidden);
    }
    expect(normalizeNewsPage({ items: [NEW], page: { hasMore: false } }).items[0]).not.toHaveProperty('snapshotKey');
  });

  it('GET /v1/news/:id parses detail additive fields; 404 maps to NOT_FOUND', async () => {
    const { client, requests } = harness(async (request) => {
      if (request.path === '/v1/news/N-1') return ok(NEW);
      if (request.path === '/v1/news/N-forbidden') return ok({ error: { code: 'FORBIDDEN', message: 'forbidden' } }, 403);
      return ok({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
    });
    const detail = await client.getNews('N-1');
    expect(requests[0]?.path).toBe('/v1/news/N-1');
    expect(detail).toMatchObject({ id: 'N-1', kind: 'policy', revision: 7 });
    expect(detail).not.toHaveProperty('snapshotKey');
    const missing = await caught(client.getNews('N-missing'));
    expect(missing.code).toBe('NOT_FOUND');
    const forbidden = await caught(client.getNews('N-forbidden'));
    expect(forbidden).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(normalizeNewsDetail(NEW)).not.toHaveProperty('overrideJson');
    expect(detail.effectiveTo).toBeNull();
    const pageWithNull = normalizeNewsPage({ items: [{ ...NEW, effectiveFrom: null, effectiveTo: null }], page: { hasMore: false } });
    expect(pageWithNull.items[0]).toHaveProperty('effectiveFrom', null);
    expect(pageWithNull.items[0]).toHaveProperty('effectiveTo', null);
  });
});

describe('P1-1b ETag/If-None-Match/304 for list, detail and news (304 keeps local data, never error)', () => {
  it('list: second identical request sends If-None-Match and reuses cached page on 304; changed cursor/query sends no old ETag', async () => {
    const { client, requests } = harness(async (request) => {
      if (request.query?.cursor === 'other') return ok({ items: [], page: { hasMore: false } }, 200, { etag: 'W/"other"' });
      if (request.headers?.['If-None-Match'] === 'W/"listhash"') return ok(null, 304, { etag: 'W/"listhash"' });
      return ok({ items: [{ ...LIST_ITEM, revision: 2 }], page: { hasMore: true, cursor: 'next' }, counts: { all: 1 } }, 200, { etag: 'W/"listhash"', 'cache-control': 'private, no-cache' });
    });
    const first = await client.listTenders({ limit: 100 });
    expect(first.page).toEqual({ hasMore: true, cursor: 'next' });
    const second = await client.listTenders({ limit: 100 });
    expect(second.items[0]?.revision).toBe(2);
    expect(second.page.hasMore).toBe(true);
    expect(requests[1]?.headers?.['If-None-Match']).toBe('W/"listhash"');
    // A different query/cursor must not reuse the old ETag.
    await client.listTenders({ limit: 100, cursor: 'other' });
    expect(requests[2]?.headers?.['If-None-Match']).toBeUndefined();
    client.clearReadCache();
    await client.listTenders({ limit: 100 });
    expect(requests[3]?.headers?.['If-None-Match']).toBeUndefined();
  });

  it('detail: sends If-None-Match only after a detail 200 ETag; 304 keeps cached detail; 403/404 never become 304/cached data', async () => {
    let mode: 'ok' | 'not-modified' | 'forbidden' = 'ok';
    const { client, requests } = harness(async () => {
      if (mode === 'not-modified') return { status: 304, headers: { etag: 'W/"5"' }, data: null };
      if (mode === 'forbidden') return ok({ error: { code: 'FORBIDDEN', message: 'forbidden' } }, 403, { etag: 'W/"5"' });
      return ok({ ...LIST_ITEM, revision: 5, attachments: [] }, 200, { etag: 'W/"5"', 'cache-control': 'private, no-cache' });
    });
    const first = await client.getTender('T-1');
    expect(requests[0]?.headers?.['If-None-Match']).toBeUndefined();
    expect(first.revision).toBe(5);
    mode = 'not-modified';
    const second = await client.getTender('T-1');
    expect(requests[1]?.headers?.['If-None-Match']).toBe('W/"5"');
    expect(second).toMatchObject({ id: 'T-1', revision: 5, title: '商机' });
    mode = 'forbidden';
    const error = await caught(client.getTender('T-1'));
    expect(error.code).toBe('FORBIDDEN');
    expect(error.status).toBe(403);
  });

  it('news legacy/page/detail each send If-None-Match and keep cached data on 304; a 304 does not alter hasMore/cursor', async () => {
    const OLD = { id: 'N-1', category: 'c', title: 't', summary: 's', url: 'https://example.invalid', publishedAt: '2026-12-01', source: 'src' };
    const NEW = { ...OLD, kind: 'k', revision: 3 };
    const calls: TenderRadarTransportRequest[] = [];
    let step = 0;
    const transport: TenderRadarTransport = {
      request: async <T>(request: TenderRadarTransportRequest) => {
        calls.push(request);
        step += 1;
        if (request.path === '/v1/news' && !request.query) {
          return (calls.length % 2 === 1 ? ok([OLD], 200, { etag: 'W/"news-old"' }) : { status: 304, headers: { etag: 'W/"news-old"' }, data: null }) as TenderRadarTransportResponse<T>;
        }
        if (request.path === '/v1/news' && request.query) {
          return (step % 2 === 1 ? ok({ items: [NEW], page: { hasMore: true, cursor: 'cnext' } }, 200, { etag: 'W/"news-page"' }) : { status: 304, headers: { etag: 'W/"news-page"' }, data: null }) as TenderRadarTransportResponse<T>;
        }
        return (step % 2 === 1 ? ok(NEW, 200, { etag: 'W/"news-detail"' }) : { status: 304, headers: { etag: 'W/"news-detail"' }, data: null }) as TenderRadarTransportResponse<T>;
      },
      subscribe: () => (async function* () {})() as AsyncIterable<never>,
    };
    const client = new TenderRadarClient({ transport });
    expect((await client.listNews())[0]?.title).toBe('t');
    expect((await client.listNews())[0]?.title).toBe('t');
    expect(calls[1]?.headers?.['If-None-Match']).toBe('W/"news-old"');
    const page1 = await client.listNewsPage({ limit: 2 });
    const page2 = await client.listNewsPage({ limit: 2 });
    expect(page1.page).toEqual({ hasMore: true, cursor: 'cnext' });
    expect(page2.page).toEqual({ hasMore: true, cursor: 'cnext' });
    expect(calls[3]?.headers?.['If-None-Match']).toBe('W/"news-page"');
    const detail1 = await client.getNews('N-1');
    const detail2 = await client.getNews('N-1');
    expect(detail1.revision).toBe(3);
    expect(detail2.revision).toBe(3);
    expect(calls[5]?.headers?.['If-None-Match']).toBe('W/"news-detail"');
  });
});

describe('normalizeConflictCurrent exact 13-key validation (review #5)', () => {
  it('N4: missing required fields return undefined (no fabricated 0/empty facts); nullable fields fill null; exact 13 keys', () => {
    const required = {
      id: 'T-1', revision: 3, contentVersion: 2, attachmentsVersion: 4, archiveState: 'active',
      followUpStatus: 'following', claimedBy: '', title: '标题', updatedAt: '2026-12-24T18:00:00+08:00',
    };
    const partial = normalizeConflictCurrent({ ...required, claimedByName: 'drop' });
    expect(partial).toBeDefined();
    expect(Object.keys(partial!).sort()).toEqual([
      'archiveReason', 'archiveState', 'archivedAt', 'attachmentsVersion', 'claimedBy', 'contentVersion',
      'deadline', 'deletedAt', 'followUpStatus', 'id', 'revision', 'title', 'updatedAt',
    ]);
    expect(partial).toMatchObject({
      ...required, archivedAt: null, archiveReason: null, deadline: null, deletedAt: null,
    });
    expect(partial).not.toHaveProperty('claimedByName');
    // Missing required fact fields -> undefined so service keeps existing cached values, never writes fake 0/empty.
    for (const missing of ['contentVersion', 'attachmentsVersion', 'title', 'updatedAt', 'claimedBy', 'archiveState', 'followUpStatus'] as const) {
      const copy: Record<string, unknown> = { ...required };
      delete copy[missing];
      expect(normalizeConflictCurrent(copy), missing).toBeUndefined();
    }
    expect(normalizeConflictCurrent({ ...required, id: '' })).toBeUndefined();
    expect(normalizeConflictCurrent({ ...required, revision: -1 })).toBeUndefined();
    expect(normalizeConflictCurrent({ ...required, revision: 1.5 })).toBeUndefined();
    expect(normalizeConflictCurrent({})).toBeUndefined();
  });
});

describe('P1-1b/P1-3 write header and 400/428 parsing framework', () => {
  it('formatIfMatch only emits W/"<positive-int>"; invalid strong ETag/*/W/"0" are rejected before transport', () => {
    expect(formatIfMatch(123)).toBe('W/"123"');
    expect(isValidIfMatch('W/"123"')).toBe(true);
    for (const invalid of ['"123"', '*', 'W/"0"', 'W/"-1"', 'W/"01"']) {
      expect(isValidIfMatch(invalid), invalid).toBe(false);
    }
    for (const invalid of ['"123"', '*', 'W/"0"', 'W/"-1"', 'W/"01"', '0', '-1']) {
      expect(() => formatIfMatch(invalid as unknown as number), invalid).toThrow(/positive integer/);
    }
    expect(formatIfMatch('123')).toBe('W/"123"');
  });

  it('invalid If-Match never reaches transport; valid W/"<rev>" passes through verbatim; passed Idempotency-Key is not regenerated', async () => {
    const { client, requests } = harness(async () => ok({ status: 'following', updatedAt: '2026-12-24T00:00:00Z', revision: 2 }));
    for (const invalid of ['"123"', '*', 'W/"0"']) {
      let error: unknown;
      try { client.updateTenderStatus('T-1', { status: 'following' }, { ifMatch: invalid, idempotencyKey: 'k1' }); }
      catch (caughtError) { error = caughtError; }
      expect(error).toBeInstanceOf(TenderRadarError);
      expect((error as TenderRadarError).code).toBe('VALIDATION_ERROR');
    }
    expect(requests).toHaveLength(0);
    await client.updateTenderStatus('T-1', { status: 'following' }, { ifMatch: 'W/"5"', idempotencyKey: 'k1' });
    expect(requests[0]?.headers).toEqual({ 'If-Match': 'W/"5"' });
    expect(requests[0]?.idempotencyKey).toBe('k1');
    expect(requests[0]?.json).toEqual({ status: 'following' });
  });

  it('400 VALIDATION_ERROR and 428 PRECONDITION_REQUIRED keep code/message/status/current', async () => {
    const { client, requests } = harness(async (request) => {
      if (request.path.endsWith('/status')) {
        return ok({ error: { code: 'VALIDATION_ERROR', message: 'If-Match must be W/"<revision>"' } }, 400);
      }
      return ok({
        error: {
          code: 'PRECONDITION_REQUIRED', message: '缺少 If-Match 请求头',
          current: { id: 'T-1', revision: 4, contentVersion: 1, attachmentsVersion: 1, archiveState: 'active', archivedAt: null, archiveReason: null, deadline: null, followUpStatus: 'new', claimedBy: '', title: 'x', updatedAt: '2026-12-24T00:00:00Z', deletedAt: null, claimedByName: 'drop' },
        },
      }, 428);
    });
    const validation = await caught(client.updateTenderStatus('T-1', { status: 'following' }, { idempotencyKey: 'k' }));
    expect(validation).toMatchObject({ code: 'VALIDATION_ERROR', status: 400, message: 'If-Match must be W/"<revision>"' });
    const precondition = await caught(client.claimTender('T-1', { idempotencyKey: 'k2' }));
    expect(precondition).toMatchObject({ code: 'PRECONDITION_REQUIRED', status: 428 });
    expect(precondition.current).toMatchObject({ id: 'T-1', revision: 4, claimedBy: '' });
    expect(precondition.current).not.toHaveProperty('claimedByName');
    expect(requests).toHaveLength(2);
  });
});
