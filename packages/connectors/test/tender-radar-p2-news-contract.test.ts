import { describe, expect, it } from 'vitest';
import {
  NEWS_CLIENT_LIMIT_MAX,
  NEWS_PAGE_LIMIT,
  NEWS_READ_MAX,
  TenderRadarClient,
  TenderRadarError,
  TenderRadarMockTransport,
  normalizeAccountConflictCurrent,
  normalizeCapabilities,
  normalizeContactConflictCurrent,
  normalizeConflictCurrent,
  normalizeNewsDetail,
  normalizeNewsLegacy,
  normalizeNewsPage,
  normalizeOpportunityConflictCurrent,
  normalizeTender,
  normalizeTenderList,
  resolveCapabilities,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '../src/tender-radar/index.js';

function ok<T>(data: T, status = 200, headers: Record<string, string> = {}): TenderRadarTransportResponse<T> {
  return { status, headers: { 'content-type': 'application/json', ...headers }, data };
}
function harness(handler: (request: TenderRadarTransportRequest) => Promise<TenderRadarTransportResponse<unknown>>) {
  const requests: TenderRadarTransportRequest[] = [];
  const transport: TenderRadarTransport = {
    request: async <T>(input: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> => {
      requests.push(input);
      return await handler(input) as TenderRadarTransportResponse<T>;
    },
    subscribe: () => (async function* () {})() as AsyncIterable<never>,
  };
  const client = new TenderRadarClient({ transport, generateIdempotencyKey: () => 'generated-key', retryDelayMs: 1 });
  return { client, requests };
}
async function caught(promise: Promise<unknown>): Promise<TenderRadarError> {
  try { await promise; throw new Error('expected rejection'); }
  catch (error) {
    expect(error).toBeInstanceOf(TenderRadarError);
    return error as TenderRadarError;
  }
}

const OLD_ROW = {
  id: 'N-1', category: '政策', title: '标题', summary: '摘要', url: 'https://example.invalid/n1',
  publishedAt: '2026-12-01T00:00:00+08:00', source: '来源',
};
const NEW_ROW = {
  ...OLD_ROW, kind: 'policy', issuer: '发布方', channel: 'web',
  effectiveFrom: '2026-12-01T00:00:00+08:00', effectiveTo: null, revision: 7,
  snapshotKey: 'must-not-leak', rawSnapshot: '{"raw":true}', overrideJson: '{}',
};

describe('P2-News contract · parameterized query & envelope (C2 §2)', () => {
  it('exposes frozen constants', () => {
    expect(NEWS_PAGE_LIMIT).toBe(20);
    expect(NEWS_CLIENT_LIMIT_MAX).toBe(50);
    expect(NEWS_READ_MAX).toBe(2000);
  });

  it('limit:20 sends only {limit:20}; page shape has cursor only when hasMore=true and drops total/top-level aliases', async () => {
    const { client, requests } = harness(async () => ok({ items: [NEW_ROW], page: { hasMore: true, cursor: 'c2', total: 99 }, total: 5, hasMore: true, nextCursor: 'nope' }));
    const page = await client.listNewsPage({ limit: 20 });
    expect(requests[0]?.query).toEqual({ limit: 20 });
    expect(Object.keys(page.page).sort()).toEqual(['cursor', 'hasMore']);
    expect(page.page).toEqual({ hasMore: true, cursor: 'c2' });
    expect(page).not.toHaveProperty('total');
    expect(page).not.toHaveProperty('nextCursor');
    expect(page).not.toHaveProperty('hasMore');
    const noCursor = normalizeNewsPage({ items: [], page: { hasMore: false, total: 99, cursor: 'ignored' } });
    expect(noCursor.page).toEqual({ hasMore: false });
    expect(noCursor.page).not.toHaveProperty('total');
    expect(noCursor.page).not.toHaveProperty('cursor');
  });

  it('kind is whitelisted, sent when present, and invalid kind is rejected locally with zero requests', async () => {
    const { client, requests } = harness(async () => ok({ items: [], page: { hasMore: false } }));
    await client.listNewsPage({ limit: 20, kind: 'policy' });
    await client.listNewsPage({ limit: 20, kind: 'news' });
    await client.listNewsPage({ kind: 'policy' });
    expect(requests.map((request) => request.query)).toEqual([
      { limit: 20, kind: 'policy' },
      { limit: 20, kind: 'news' },
      { kind: 'policy' },
    ]);
    const invalid = await caught(client.listNewsPage({ limit: 20, kind: 'invalid' as never }));
    expect(invalid.code).toBe('VALIDATION_ERROR');
    expect(requests).toHaveLength(3);
  });

  it('cursor is forwarded; desktop client self-limit rejects 0/51/100/1.5/string locally (0 requests); limit=50 passes; server 1..100 cap stays in mock only', async () => {
    const { client, requests } = harness(async () => ok({ items: [], page: { hasMore: false } }));
    await client.listNewsPage({ limit: 20, cursor: 'c2' });
    expect(requests[0]?.query).toEqual({ limit: 20, cursor: 'c2' });
    for (const limit of [0, 51, 100, 1.5, '20' as unknown as number]) {
      const error = await caught(client.listNewsPage({ limit }));
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.message).toBe('每页条数需为 1–50 的整数');
    }
    expect(requests).toHaveLength(1);
    await client.listNewsPage({ limit: 50 });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.query).toEqual({ limit: 50 });
    for (const limit of [0, 51, 100, 1.5, '20' as unknown as number]) {
      const error = await caught(client.listNewsPage({ limit }));
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.message).toBe('每页条数需为 1–50 的整数');
    }
    expect(requests).toHaveLength(2);
    await expect(client.listNewsPage({})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('from/to: valid YYYY-MM-DD and RFC3339 pass through; bad format/calendar/from>to rejected locally; no auto window', async () => {
    const { client, requests } = harness(async () => ok({ items: [], page: { hasMore: false } }));
    await client.listNewsPage({ from: '2026-01-01', to: '2026-02-01', limit: 20 });
    expect(requests[0]?.query).toEqual({ from: '2026-01-01', to: '2026-02-01', limit: 20 });
    await client.listNewsPage({ from: '2026-01-01T00:00:00+08:00', to: '2026-02-01T00:00:00+08:00', limit: 20 });
    expect(requests[1]?.query).toEqual({ from: '2026-01-01T00:00:00+08:00', to: '2026-02-01T00:00:00+08:00', limit: 20 });
    await client.listNewsPage({ limit: 20 });
    expect(requests[2]?.query).toEqual({ limit: 20 });
    expect(requests[2]?.query).not.toHaveProperty('from');
    expect(requests[2]?.query).not.toHaveProperty('to');
    const reversed = await caught(client.listNewsPage({ from: '2026-02-02', to: '2026-01-01', limit: 20 }));
    expect(reversed.code).toBe('VALIDATION_ERROR');
    expect(reversed.message).toBe('开始日期不能晚于结束日期');
    for (const query of [{ from: '2026-13-99' }, { to: 'bad' }]) {
      const error = await caught(client.listNewsPage({ ...query, limit: 20 }));
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.message).toBe('日期格式无效，需为 YYYY-MM-DD');
    }
    expect(requests).toHaveLength(3);
  });

  it('400 envelope maps to VALIDATION_ERROR (not NEWS_INVALID_QUERY); 404 to NOT_FOUND; 403 preserved', async () => {
    let mode: '400' | '404' | '403' = '400';
    const { client } = harness(async () => {
      if (mode === '400') return ok({ error: { code: 'VALIDATION_ERROR', message: 'limit must be 1..100' } }, 400);
      if (mode === '404') return ok({ error: { code: 'NOT_FOUND', message: 'news not found' } }, 404);
      return ok({ error: { code: 'FORBIDDEN', message: 'forbidden' } }, 403);
    });
    expect((await caught(client.listNewsPage({ limit: 20 }))).code).toBe('VALIDATION_ERROR');
    mode = '404';
    expect((await caught(client.getNews('N-missing'))).code).toBe('NOT_FOUND');
    mode = '403';
    const forbidden = await caught(client.getNews('N-forbidden'));
    expect(forbidden.code).toBe('FORBIDDEN');
    expect(forbidden.status).toBe(403);
  });

  it('normalizeNewsLegacy ignores object page envelopes (only top-level array is legacy); normalizeNewsPage top-level array degrades to legacy 7-field rows', () => {
    expect(normalizeNewsLegacy({ items: [OLD_ROW], page: { hasMore: true, cursor: 'legacy-c' } })).toEqual([]);
    const page = normalizeNewsPage([{ ...OLD_ROW, publishedAt: null, snapshotKey: 'x', rawSnapshot: 'y', overrideJson: 'z' }]);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.publishedAt).toBe('');
    expect(Object.keys(page.items[0]!).sort()).toEqual(['category', 'id', 'publishedAt', 'source', 'summary', 'title', 'url']);
    expect(page.page).toEqual({ hasMore: false });
    expect(page.page).not.toHaveProperty('cursor');
    expect(JSON.stringify(page)).not.toContain('snapshotKey');
  });

  it('publishedAt differs between legacy and parameterized/detail branches for all malformed inputs', () => {
    const values: Array<{ publishedAt?: unknown }> = [
      { publishedAt: null }, {}, { publishedAt: '' }, { publishedAt: '   ' },
      { publishedAt: 123 }, { publishedAt: 'not-a-date' }, { publishedAt: '2026-12-01T00:00:00+08:00' },
    ];
    const make = (value: { publishedAt?: unknown }) => {
      const row: Record<string, unknown> = { ...OLD_ROW };
      delete row.publishedAt;
      return { ...row, ...value };
    };
    const legacy = values.map((value) => normalizeNewsLegacy([make(value)])[0]!.publishedAt);
    expect(legacy).toEqual(['', '', '', '', '', 'not-a-date', '2026-12-01T00:00:00+08:00']);
    for (const makePage of [
      (row: unknown) => normalizeNewsPage({ items: [row], page: { hasMore: false } }).items[0]!,
      (row: unknown) => normalizeNewsDetail(row),
    ]) {
      const branch = values.map((value) => makePage(make(value)).publishedAt);
      expect(branch).toEqual([null, null, null, null, null, 'not-a-date', '2026-12-01T00:00:00+08:00']);
    }
    const parsed = normalizeNewsDetail({ ...NEW_ROW, issuer: undefined, channel: undefined, effectiveFrom: undefined, effectiveTo: undefined });
    expect(parsed).not.toHaveProperty('issuer');
    expect(parsed).not.toHaveProperty('channel');
    expect(parsed).not.toHaveProperty('effectiveFrom');
    expect(parsed).not.toHaveProperty('effectiveTo');
    expect(parsed.revision).toBe(7);
    expect(parsed.publishedAt).toBe('2026-12-01T00:00:00+08:00');
  });

  it('legacy no-arg listNews sends no query and keeps only the old 7 fields; getNews uses /v1/news/:id', async () => {
    const { client, requests } = harness(async (request) => {
      if (request.path === '/v1/news') return ok([NEW_ROW]);
      if (request.path === '/v1/news/N-1') return ok(NEW_ROW);
      return ok({ error: { code: 'NOT_FOUND', message: 'missing' } }, 404);
    });
    const legacy = await client.listNews();
    expect(requests[0]?.query).toBeUndefined();
    expect(legacy[0]).not.toHaveProperty('kind');
    expect(legacy[0]).not.toHaveProperty('revision');
    expect(Object.keys(legacy[0]!).sort()).toEqual(['category', 'id', 'publishedAt', 'source', 'summary', 'title', 'url']);
    const detail = await client.getNews('N-1');
    expect(requests[1]?.path).toBe('/v1/news/N-1');
    expect(detail).toMatchObject({ id: 'N-1', kind: 'policy', issuer: '发布方', channel: 'web', revision: 7 });
    expect(detail.effectiveTo).toBeNull();
    expect(JSON.stringify(detail)).not.toContain('snapshotKey');
    expect((await caught(client.getNews('missing'))).code).toBe('NOT_FOUND');
  });
});

describe('P2 capabilities additive parsing (C2 §3)', () => {
  it('six explicit bits keep all six; four-bit legacy keeps exactly four keys (toEqual)', () => {
    const six = resolveCapabilities({ capabilities: {
      lifecycle: true, delta: false, annotations: true, writeIdempotency: false, newsPaging: true, crm: false,
    } });
    expect(six.legacy).toBe(false);
    expect(six.capabilities).toEqual({
      lifecycle: true, delta: false, annotations: true, writeIdempotency: false, newsPaging: true, crm: false,
    });
    expect(six.enabled).toEqual(six.capabilities);
    const four = resolveCapabilities({ capabilities: {
      lifecycle: true, delta: false, annotations: true, writeIdempotency: false,
    } });
    expect(four.capabilities).toEqual({ lifecycle: true, delta: false, annotations: true, writeIdempotency: false });
    expect(Object.keys(four.capabilities!).sort()).toEqual(['annotations', 'delta', 'lifecycle', 'writeIdempotency']);
    expect(normalizeCapabilities({ lifecycle: true })).toEqual({
      lifecycle: true, delta: false, annotations: false, writeIdempotency: false,
    });
    expect(normalizeCapabilities({ lifecycle: true, newsPaging: false })).toEqual({
      lifecycle: true, delta: false, annotations: false, writeIdempotency: false, newsPaging: false,
    });
  });

  it('missing capabilities => legacy with four false keys and absent bits stay absent; bits are independent', () => {
    const legacy = resolveCapabilities({ userId: 'u1' });
    expect(legacy.legacy).toBe(true);
    expect(legacy.capabilities).toBeUndefined();
    expect(legacy.enabled).toEqual({ lifecycle: false, delta: false, annotations: false, writeIdempotency: false });
    expect(Object.keys(legacy.enabled)).toHaveLength(4);
    const empty = resolveCapabilities({ capabilities: {} });
    expect(empty.legacy).toBe(false);
    expect(empty.capabilities).not.toHaveProperty('newsPaging');
    expect(empty.capabilities).not.toHaveProperty('crm');
    expect(empty.capabilities?.newsPaging === true).toBe(false);
    const onlyNews = resolveCapabilities({ capabilities: { newsPaging: true, crm: false } });
    expect(onlyNews.capabilities?.newsPaging).toBe(true);
    expect(onlyNews.capabilities?.crm).toBe(false);
    const onlyCrm = resolveCapabilities({ capabilities: { newsPaging: false, crm: true } });
    expect(onlyCrm.capabilities?.newsPaging).toBe(false);
    expect(onlyCrm.capabilities?.crm).toBe(true);
  });
});

describe('P2 shared error envelopes · four current shapes + allowedNextStages', () => {
  const opportunityCurrent = {
    id: 'OP-1', opportunityId: 'OP-1', tenderId: 'T-1', revision: 9, archiveState: 'active',
    archivedAt: null, archiveReason: 'manual', stage: 'following', paused: false, status: 'following',
    ownerId: null, ownerName: null, accountId: 'ACC-1', accountMatch: 'exact_credit', creditCodeMissing: false,
    allowedNextStages: ['following', 'bidding', 'bogus'], adminRollbackStages: ['lead', 'lead'], updatedAt: '2026-12-25T00:00:00+08:00',
  };
  const accountCurrent = { id: 'ACC-1', name: '客户 1', creditCode: null, revision: 3, updatedAt: '2026-12-25T00:00:00+08:00', creditCodeMissing: true };
  const contactCurrent = { id: 'C-1', accountId: 'ACC-1', name: '联系人', revision: 2, updatedAt: '2026-12-25T00:00:00+08:00', phone: 'must-drop' };
  const tenderCurrent = {
    id: 'T-1', revision: 5, contentVersion: 2, attachmentsVersion: 1, archiveState: 'active',
    archivedAt: null, archiveReason: null, deadline: null, followUpStatus: 'following', claimedBy: '', title: '公告',
    updatedAt: '2026-12-25T00:00:00+08:00', deletedAt: null, stage: 'following', paused: false, opportunityId: 'OP-1',
  };

  it('normalizers keep fixed shapes, normalize legacy manual -> admin, filter stages, strip PII', () => {
    const op = normalizeOpportunityConflictCurrent(opportunityCurrent);
    expect(op).toMatchObject({
      id: 'OP-1', opportunityId: 'OP-1', tenderId: 'T-1', revision: 9, archiveReason: 'admin',
      stage: 'following', paused: false, status: 'following', accountMatch: 'exact_credit',
      allowedNextStages: ['following', 'bidding'], adminRollbackStages: ['lead'],
    });
    expect(Object.keys(op!).sort()).toEqual([
      'accountId', 'accountMatch', 'adminRollbackStages', 'allowedNextStages', 'archiveReason', 'archiveState',
      'archivedAt', 'creditCodeMissing', 'id', 'opportunityId', 'ownerId', 'ownerName', 'paused', 'revision',
      'stage', 'status', 'tenderId', 'updatedAt',
    ]);
    expect(normalizeOpportunityConflictCurrent({ ...opportunityCurrent, revision: undefined })).toBeUndefined();
    expect(normalizeOpportunityConflictCurrent({ ...opportunityCurrent, stage: 'bogus' })).toBeUndefined();
    expect(normalizeAccountConflictCurrent(accountCurrent)).toEqual(accountCurrent);
    expect(normalizeContactConflictCurrent(contactCurrent)).toEqual({
      id: 'C-1', accountId: 'ACC-1', name: '联系人', revision: 2, updatedAt: '2026-12-25T00:00:00+08:00',
    });
    const emptyAccount = normalizeAccountConflictCurrent({ id: 'ACC-2', name: 'N', revision: 1, updatedAt: 'x' });
    expect(emptyAccount).toMatchObject({ creditCode: null });
    expect(emptyAccount).not.toHaveProperty('creditCodeMissing');
    const tender = normalizeConflictCurrent(tenderCurrent)!;
    expect(tender).toMatchObject({ id: 'T-1', stage: 'following', paused: false, opportunityId: 'OP-1' });
    expect(Object.keys(tender)).toHaveLength(16);
    const legacyTender = normalizeConflictCurrent({ ...tenderCurrent, stage: undefined, paused: undefined, opportunityId: undefined })!;
    expect(Object.keys(legacyTender).sort()).toEqual([
      'archiveReason', 'archiveState', 'archivedAt', 'attachmentsVersion', 'claimedBy', 'contentVersion',
      'deadline', 'deletedAt', 'followUpStatus', 'id', 'revision', 'title', 'updatedAt',
    ]);
  });

  it('TenderRadarError options validate each shape separately and never mix opportunity/account/contact into current', () => {
    const error = new TenderRadarError('REVISION_CONFLICT', 'conflict', {
      current: opportunityCurrent, opportunityCurrent, accountCurrent, contactCurrent,
      allowedNextStages: ['bidding', 'bidding', 'bad' as never],
    });
    expect(error.current).toBeUndefined();
    expect(error.opportunityCurrent).toMatchObject({ tenderId: 'T-1', archiveReason: 'admin' });
    expect(error.accountCurrent).toEqual(accountCurrent);
    expect(error.contactCurrent).not.toHaveProperty('phone');
    expect(error.allowedNextStages).toEqual(['bidding']);
    const p1 = new TenderRadarError('REVISION_CONFLICT', 'conflict', { current: tenderCurrent, opportunityCurrent: opportunityCurrent });
    expect(p1.current).toMatchObject({ id: 'T-1', stage: 'following' });
    expect(p1.opportunityCurrent).toMatchObject({ opportunityId: 'OP-1' });
  });

  it('client mappedError dispatches error.current by shape and keeps allowedNextStages separate from message', async () => {
    for (const [variant, expectedField] of [
      ['opportunity', 'opportunityCurrent'], ['account', 'accountCurrent'], ['contact', 'contactCurrent'], ['tender', 'current'],
    ] as const) {
      const current = variant === 'opportunity' ? opportunityCurrent : variant === 'account' ? accountCurrent : variant === 'contact' ? contactCurrent : tenderCurrent;
      const { client } = harness(async () => ok({
        error: {
          code: variant === 'opportunity' ? 'STAGE_TRANSITION_INVALID' : 'REVISION_CONFLICT',
          message: 'server says no',
          current,
          ...(variant === 'opportunity' ? { allowedNextStages: ['following', 'bogus'] } : {}),
        },
      }, 409));
      const error = await caught(client.listTenders());
      expect((error as unknown as Record<string, unknown>)[expectedField]).toBeTruthy();
      if (variant !== 'tender') expect(error.current).toBeUndefined();
      if (variant === 'opportunity') {
        expect(error.allowedNextStages).toEqual(['following']);
        expect(error.message).not.toContain('following');
        expect(Object.keys(error.opportunityCurrent!).sort()).toContain('allowedNextStages');
      }
    }
  });

  it('ACCOUNT_CONFLICT 409 keeps its own code and does not fabricate current; PAUSED 422 keeps code', async () => {
    let code = 'ACCOUNT_CONFLICT';
    const { client } = harness(async () => ok({ error: { code, message: 'account name or credit code already exists' } }, code === 'ACCOUNT_CONFLICT' ? 409 : 422));
    const conflict = await caught(client.listTenders());
    expect(conflict.code).toBe('ACCOUNT_CONFLICT');
    expect(conflict.current).toBeUndefined();
    expect(conflict.opportunityCurrent).toBeUndefined();
    code = 'PAUSED_REQUIRES_FOLLOWING';
    const paused = await caught(client.listTenders());
    expect(paused.code).toBe('PAUSED_REQUIRES_FOLLOWING');
    expect(paused.current).toBeUndefined();
  });
});

describe('P2 tender additive parsing & legacy write responses (shared base)', () => {
  it('list/delta parse opportunityId/stage/paused and strip detail-only fields; detail parses six additive fields', () => {
    const raw = {
      id: 'T-1', title: '公告', buyer: '采购人', region: '深圳', category: '直饮水',
      publishedAt: '2026-12-01T00:00:00+08:00', updatedAt: '2026-12-02T00:00:00+08:00', version: 1,
      sources: [], summary: '', hasDetail: true, privacy: 'team',
      opportunityId: 'OP-1', stage: 'following', paused: true,
      allowedNextStages: ['bidding', 'bidding', 'bogus'], adminRollbackStages: ['lead', 'bogus'],
      accountId: 'ACC-1', accountMatch: 'exact_name', creditCodeMissing: true,
    };
    const item = normalizeTenderList({ items: [raw] })[0]!;
    expect(item).toMatchObject({ opportunityId: 'OP-1', stage: 'following', paused: true });
    for (const key of ['allowedNextStages', 'adminRollbackStages', 'accountId', 'accountMatch', 'creditCodeMissing']) {
      expect(item, key).not.toHaveProperty(key);
    }
    const detail = normalizeTender(raw);
    expect(detail).toMatchObject({
      allowedNextStages: ['bidding'], adminRollbackStages: ['lead'], accountId: 'ACC-1',
      accountMatch: 'exact_name', creditCodeMissing: true,
    });
    const missing = normalizeTender({ ...raw, opportunityId: null, stage: 'bogus', paused: 'yes', accountId: null, accountMatch: 'bogus', creditCodeMissing: 'x' });
    expect(missing).toMatchObject({ opportunityId: null, accountId: null });
    expect(missing).not.toHaveProperty('stage');
    expect(missing).not.toHaveProperty('paused');
    expect(missing).not.toHaveProperty('accountMatch');
    expect(missing).not.toHaveProperty('creditCodeMissing');
    const emptyDetail = normalizeTender({ ...raw, allowedNextStages: undefined, adminRollbackStages: undefined, accountId: undefined, accountMatch: undefined, creditCodeMissing: undefined });
    expect(emptyDetail).not.toHaveProperty('allowedNextStages');
    expect(emptyDetail).not.toHaveProperty('creditCodeMissing');
  });

  it('legacy write responses preserve additive present-only and old fixtures stay compatible', async () => {
    const additive = {
      opportunityId: 'OP-1', stage: 'following', paused: false, allowedNextStages: ['bidding', 'bogus'],
      adminRollbackStages: [], accountId: 'ACC-1', accountMatch: 'created', creditCodeMissing: false,
    };
    const { client } = harness(async (request) => {
      if (request.path === '/v1/tenders/T-1/claim' && request.method === 'DELETE') {
        return request.query?.cursor ? ok({ released: true, ...additive }) : ok({ released: true, ...additive });
      }
      if (request.path === '/v1/tenders/T-1/claim') return ok({ userId: 'u1', userName: '张三', claimedAt: '2026-12-25T00:00:00+08:00', ...additive });
      if (request.path === '/v1/tenders/T-1/status') return ok({ status: 'following', updatedAt: '2026-12-25T00:00:00+08:00', ...additive });
      return ok({ error: { code: 'NOT_FOUND', message: 'x' } }, 404);
    });
    const claim = await client.claimTender('T-1');
    expect(claim).toMatchObject({ ...additive, allowedNextStages: ['bidding'] });
    const released = await client.releaseClaim('T-1');
    expect(released).toMatchObject({ released: true, opportunityId: 'OP-1', stage: 'following', accountMatch: 'created' });
    expect(released.allowedNextStages).toEqual(['bidding']);
    const status = await client.updateTenderStatus('T-1', { status: 'following' });
    expect(status).toMatchObject({ status: 'following', opportunityId: 'OP-1', creditCodeMissing: false });
    const old = harness(async () => ok({ released: true }));
    expect(await old.client.releaseClaim('T-1')).toEqual({ released: true });
  });
});

describe('P2-News mock fixtures', () => {
  it('supports six-bit/legacy capability fixtures and parameterized news fixtures with 404/400', async () => {
    const transport = new TenderRadarMockTransport({ capabilities: {
      lifecycle: true, delta: true, annotations: true, writeIdempotency: true, newsPaging: true, crm: false,
    } });
    const client = new TenderRadarClient({ transport, maxRetries: 0 });
    const me = await client.getMe();
    expect(me.capabilities).toMatchObject({ newsPaging: true, crm: false });
    const page = await client.listNewsPage({ limit: 20 });
    expect(page.page).toEqual({ hasMore: false });
    expect(page.items.some((item) => item.publishedAt === null)).toBe(true);
    const policy = await client.listNewsPage({ limit: 20, kind: 'policy' });
    expect(policy.items.every((item) => item.kind === 'policy')).toBe(true);
    expect((await caught(client.getNews('missing-news'))).code).toBe('NOT_FOUND');
    // Mock is the platform server: its own limit range remains 1..100 (100 accepted; 0/101 rejected).
    const hundred = await transport.request({ method: 'GET', path: '/v1/news', query: { limit: 100 } });
    expect(hundred.status).toBe(200);
    expect((hundred.data as { page: { hasMore: boolean } }).page).toEqual({ hasMore: false });
    const one = await transport.request({ method: 'GET', path: '/v1/news', query: { limit: 1 } });
    expect(one.status).toBe(200);
    for (const query of [{ kind: 'invalid' }, { limit: 0 }, { limit: 101 }, { from: '2026-13-99' }, { from: '2026-02-02', to: '2026-01-01' }, { cursor: 'bad' }]) {
      const response = await transport.request({ method: 'GET', path: '/v1/news', query: query as Record<string, string | number> });
      expect(response.status, JSON.stringify(query)).toBe(400);
      expect((response.data as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
    }
    const legacy = new TenderRadarMockTransport();
    expect((await new TenderRadarClient({ transport: legacy, maxRetries: 0 }).getMe()).capabilities).toBeUndefined();
    const arrayTransport = new TenderRadarMockTransport({ newsParamArray: true });
    const arrayPage = await new TenderRadarClient({ transport: arrayTransport, maxRetries: 0 }).listNewsPage({ limit: 20 });
    expect(arrayPage.items.length).toBe(1);
    expect(arrayPage.page).toEqual({ hasMore: false });
  });
});
