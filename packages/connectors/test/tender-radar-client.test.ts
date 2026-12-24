import { describe, expect, it, vi } from 'vitest';
import {
  TenderRadarClient,
  TenderRadarError,
  TenderRadarMockTransport,
  TENDER_RADAR_DEMO_FIXTURE,
  TENDER_RADAR_DEMO_NOTICE,
  buildSharedOpportunityRequest,
  createTenderRadarMockTransport,
  type SharedOpportunityInput,
  type TenderRadarSseEvent,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '../src/index.js';

function ok<T>(data: T, status = 200): TenderRadarTransportResponse<T> {
  return { status, headers: { 'content-type': 'application/json' }, data };
}

function harness(
  handler: (request: TenderRadarTransportRequest, attempt: number) => Promise<TenderRadarTransportResponse<unknown>> = async () => ok({}),
  options: { maxRetries?: number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
) {
  let attempt = 0;
  const request = vi.fn(async <T>(input: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> => {
    attempt += 1;
    return await handler(input, attempt) as TenderRadarTransportResponse<T>;
  });
  const subscribe = vi.fn(async function* <T>(
    _request: TenderRadarTransportRequest,
    _options?: { signal?: AbortSignal; lastEventId?: string },
  ) {
    yield { id: '1', event: 'progress', data: { demonstrationOnly: true } as T };
  });
  const transport: TenderRadarTransport = {
    request: <T>(input: TenderRadarTransportRequest) => request(input) as Promise<TenderRadarTransportResponse<T>>,
    subscribe: <T>(input: TenderRadarTransportRequest, options?: { signal?: AbortSignal; lastEventId?: string }) =>
      subscribe(input, options) as AsyncIterable<TenderRadarSseEvent<T>>,
  };
  const client = new TenderRadarClient({
    transport,
    generateIdempotencyKey: () => 'generated-key',
    retryDelayMs: 10,
    ...options,
  });
  return { client, request, subscribe, transport };
}

function expectSyncCode(action: () => unknown, code: string): TenderRadarError {
  try {
    action();
    throw new Error('expected rejection');
  } catch (error) {
    expect(error).toBeInstanceOf(TenderRadarError);
    expect((error as TenderRadarError).code).toBe(code);
    return error as TenderRadarError;
  }
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<TenderRadarError> {
  try {
    await promise;
    throw new Error('expected rejection');
  } catch (error) {
    expect(error).toBeInstanceOf(TenderRadarError);
    expect((error as TenderRadarError).code).toBe(code);
    return error as TenderRadarError;
  }
}

describe('TenderRadarClient reads and explicit mock fixtures', () => {
  it('passes the live /v1/tenders shape through unchanged (counts/items/page, band inside score)', async () => {
    // Fixture copied from the real deployment response (2026-12-12, qa-sales).
    // Do not replace it with a fake `{ data: { items } }` envelope: the platform returns
    // the list object at the top level, and `band` lives in `score.band`.
    const live = {
      counts: { all: 95, following: 0, strong: 1, urgent: 19 },
      items: [{
        agencyName: '华采招标集团有限公司', bidMethod: '公开招标', bidNo: 'HCZB-2026-ZB1791',
        buyer: '巢湖学院', category: 'goods', categoryNames: ['直饮水设备'],
        deadline: '2026-12-31T00:00:00+08:00', followUp: false, hasDetail: true,
        id: '66aea5be88164691bcf0b2dab53105af', kind: 'tender', privacy: 'team',
        publishedAt: '2026-12-11T00:00:00+08:00', region: '安徽/合肥/包河区',
        score: { band: 'watch', confidence: 'low', total: 54, type: 'quick' },
        summary: '直饮水设备采购', title: '巢湖学院直饮水设备采购项目', updatedAt: '2026-12-11T00:00:00+08:00', version: 1,
      }],
      page: { cursor: 'bzoyMA', hasMore: true, total: 95 },
    };
    const { client, request } = harness(async () => ok(live));
    const list = await client.listTenders({ limit: 100 });
    expect(list.items).toHaveLength(1);
    expect(list.items[0].score?.band).toBe('watch');
    expect((list as unknown as { counts: { all: number } }).counts.all).toBe(95);
    expect(list.page).toEqual({ cursor: 'bzoyMA', hasMore: true, total: 95 });
    // 分页参数是 limit，不是 pageSize。
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: '/v1/tenders', query: { limit: 100 } }));
    expect(request.mock.calls[0][0].query).not.toHaveProperty('pageSize');
  });

  it('uses relative transport paths for list/detail/document/attachment/timeline/similar/news/health/usage/me', async () => {
    const transport = createTenderRadarMockTransport();
    const client = new TenderRadarClient({ transport });
    expect(transport.mode).toBe('mock');
    expect(TENDER_RADAR_DEMO_FIXTURE.demonstrationOnly).toBe(true);
    expect(TENDER_RADAR_DEMO_FIXTURE.notice).toBe(TENDER_RADAR_DEMO_NOTICE);

    const list = await client.listTenders({ cursor: 'next', updatedSince: '2026-11-26', hasDetail: true, minScore: 80 });
    expect(list.items[0].title).toContain('[演示]');
    expect(list).toMatchObject({ demonstrationOnly: true, fixture: 'fixture' });
    expect(list.page.hasMore).toBe(true);
    expect(transport.requests[0]).toMatchObject({
      method: 'GET', path: '/v1/tenders', query: { cursor: 'next', updatedSince: '2026-11-26', hasDetail: true, minScore: 80 },
    });
    expect(transport.requests[0].path.startsWith('/v1/')).toBe(true);

    const id = TENDER_RADAR_DEMO_FIXTURE.tender.id;
    expect((await client.getTender(id)).attachments).toHaveLength(1);
    expect((await client.getTenderDocument(id)).pages[0].text).toBe(TENDER_RADAR_DEMO_NOTICE);
    expect(new TextDecoder().decode(await client.getTenderAttachment(id, 'demo-attachment-001'))).toBe(TENDER_RADAR_DEMO_NOTICE);
    expect(await client.getTenderTimeline(id)).toHaveLength(1);
    expect(await client.getSimilarCases(id)).toHaveLength(1);
    expect(await client.listNews()).toHaveLength(1);
    expect((await client.getDigest()).newTenders).toHaveLength(1);
    expect((await client.listProductCards())[0].type).toBe('product');
    expect((await client.getTenantConfig()).automaticAnalysis.enabled).toBe(false);
    expect(await client.getSourceHealth()).toHaveLength(1);
    expect((await client.getUsage()).todayTokens).toBe(12_000);
    expect((await client.getMe()).roles).toEqual(['sales']);
    expect((await client.listTenders({ cursor: 'end' })).items).toEqual([]);
    expect(transport.requests.every((entry) => !('url' in entry) && !('token' in entry))).toBe(true);
  });

  it('covers analysis creation/status/read/cancel/feedback/export and SSE events', async () => {
    const transport = new TenderRadarMockTransport();
    const client = new TenderRadarClient({ transport, generateIdempotencyKey: () => 'analysis-key' });
    const analysisId = TENDER_RADAR_DEMO_FIXTURE.analysis.analysisId;
    const created = await client.createAnalysis(TENDER_RADAR_DEMO_FIXTURE.tender.id, {
      type: 'team', tenderVersion: 1, force: true, reason: 'regenerate',
    });
    expect(created.analysisId).toBe(analysisId);
    expect(transport.requests[0]).toMatchObject({ method: 'POST', idempotencyKey: 'analysis-key' });
    expect(transport.requests[0].json).toEqual({ type: 'team', tenderVersion: 1, force: true, reason: 'regenerate' });
    expect((await client.getAnalysisStatus(analysisId)).stage).toBe('completed');
    expect((await client.getAnalysis(analysisId)).sections).toHaveLength(10);
    expect((await client.cancelAnalysis(analysisId)).status).toBe('cancelled');
    expect((await client.submitAnalysisFeedback(analysisId, { verdict: 'worthwhile', reason: '演示反馈' })).verdict).toBe('worthwhile');
    expect((await client.exportAnalysis(analysisId)).exportId).toBe('demo-export-001');
    const events = [];
    for await (const event of client.subscribeAnalysisEvents(analysisId, { lastEventId: '1' })) events.push(event);
    expect(events.map((event) => event.data.stage)).toEqual(['generating_report', 'completed']);
    expect(transport.requests.filter((entry) => entry.method !== 'GET').every((entry) => entry.idempotencyKey)).toBe(true);
  });

  it('subscribes through the injected SSE transport and propagates cancellation', async () => {
    const { client, subscribe } = harness();
    const controller = new AbortController();
    const iterator = client.subscribeAnalysisEvents('a/1', { signal: controller.signal, lastEventId: '7' })[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.data).toEqual({ demonstrationOnly: true });
    expect(subscribe).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'GET', path: '/v1/analyses/a%2F1/events', signal: controller.signal }),
      { signal: controller.signal, lastEventId: '7' },
    );
    controller.abort();
    await iterator.return?.();
  });
});

describe('TenderRadarClient writes, privacy and idempotency', () => {
  it('attaches an idempotency key to every write, retaining an explicitly replayed key', async () => {
    const { client, request } = harness();
    const options = { idempotencyKey: 'same-action' };
    await client.claimTender('tender-1', options);
    await client.releaseClaim('tender-1', options);
    await client.updateTenderStatus('tender-1', { status: 'following', note: '团队备注' }, options);
    await client.createAnalysis('tender-1', { type: 'quick' }, options);
    await client.cancelAnalysis('analysis-1', options);
    await client.submitAnalysisFeedback('analysis-1', { verdict: 'not_worthwhile', reason: '不匹配' }, options);
    await client.exportAnalysis('analysis-1', options);
    await client.createSharedOpportunity({ title: '演示共享商机' }, options);
    await client.uploadAttachment({ filename: 'demo.pdf', contentType: 'application/pdf', bytes: new Uint8Array([1, 2]) }, options);
    expect(request).toHaveBeenCalledTimes(9);
    for (const [index, call] of request.mock.calls.entries()) {
      expect(call[0].idempotencyKey).toBe('same-action');
      if (index === 1) expect(call[0]).toMatchObject({ method: 'DELETE', path: '/v1/tenders/tender-1/claim' });
    }
    expect(request.mock.calls[8][0].bytes).toEqual(new Uint8Array([1, 2]));
    await client.updateTenderStatus('tender-1', { status: 'following' });
    expect(request.mock.calls[9][0].idempotencyKey).toBe('generated-key');
  });

  it('rejects contact/phone/overlay/private/unknown fields before transport and sends only the business whitelist', async () => {
    const { client, request } = harness();
    for (const field of ['contact', 'phone', 'overlay', 'private', 'personalNotes', 'annotations']) {
      const input = { title: '演示', [field]: 'must-not-leave-the-device' } as SharedOpportunityInput;
      expectSyncCode(() => client.createSharedOpportunity(input), 'VALIDATION_ERROR');
      expect(() => buildSharedOpportunityRequest(input)).toThrow(TenderRadarError);
    }
    expectSyncCode(() => client.createSharedOpportunity({
      title: '演示', budget: { amount: 1, currency: 'CNY', phone: 'secret' },
    } as unknown as SharedOpportunityInput), 'VALIDATION_ERROR');
    expect(request).not.toHaveBeenCalled();

    await client.createSharedOpportunity({
      title: '演示共享商机', buyer: '演示单位', region: '演示市', category: '直饮水',
      budget: { amount: 100, currency: 'CNY' }, deadline: '2026-12-20', description: '业务需求',
      sourceUrl: 'https://example.invalid/source', uploadIds: ['upload-1'],
    });
    expect(request.mock.calls[0][0].json).toEqual({
      title: '演示共享商机', buyer: '演示单位', region: '演示市', category: '直饮水',
      budget: { amount: 100, currency: 'CNY' }, deadline: '2026-12-20', description: '业务需求',
      sourceUrl: 'https://example.invalid/source', uploadIds: ['upload-1'],
    });
    expect(JSON.stringify(request.mock.calls[0][0])).not.toMatch(/contact|phone|overlay|private/i);
  });

  it.each([undefined, null, '', '   '])('refuses export without analysis id %j with zero transport requests', async (analysisId) => {
    const { client, request } = harness();
    expectSyncCode(() => client.exportAnalysis(analysisId), 'VALIDATION_ERROR');
    expect(request).not.toHaveBeenCalled();
  });

  it('encodes path ids and validates upload metadata without making requests', async () => {
    const { client, request } = harness();
    expectSyncCode(() => client.getTender(''), 'VALIDATION_ERROR');
    expectSyncCode(() => client.uploadAttachment({ filename: 'bad\nname.pdf', contentType: 'application/pdf', bytes: new Uint8Array() }), 'VALIDATION_ERROR');
    expect(request).not.toHaveBeenCalled();
    await client.getTender('id/with spaces');
    expect(request.mock.calls[0][0].path).toBe('/v1/tenders/id%2Fwith%20spaces');
  });
});

describe('TenderRadarClient errors, retries and cancellation', () => {
  it.each([
    [400, undefined, 'VALIDATION_ERROR'],
    [401, undefined, 'AUTHENTICATION_REQUIRED'],
    [402, undefined, 'QUOTA_EXCEEDED'],
    [403, undefined, 'FORBIDDEN'],
    [404, undefined, 'NOT_FOUND'],
    [409, undefined, 'CONFLICT'],
    [422, undefined, 'VALIDATION_ERROR'],
    [429, undefined, 'RATE_LIMITED'],
    [503, undefined, 'SOURCE_UNAVAILABLE'],
    [409, 'ANALYSIS_ALREADY_COMPLETE', 'ANALYSIS_ALREADY_COMPLETE'],
  ] as const)('maps HTTP %s to %s/%s', async (status, suppliedCode, expected) => {
    const { client, request } = harness(async () => ({
      status,
      headers: { 'x-request-id': 'request-1' },
      data: { code: suppliedCode, message: 'readable server error' },
    }), { maxRetries: 0 });
    const error = await expectCode(client.getMe(), expected);
    expect(error.status).toBe(status);
    expect(error.requestId).toBe('request-1');
    expect(error.message).toBe('readable server error');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('retries idempotent GET on 5xx and transport failure, but not permanent 4xx', async () => {
    const read = harness(async (_input, attempt) => attempt < 3
      ? (attempt === 1 ? ok({ error: 'temporary' }, 500) : Promise.reject(new Error('offline')))
      : ok({ userId: 'u1' }));
    expect((await read.client.getMe()).userId).toBe('u1');
    expect(read.request).toHaveBeenCalledTimes(3);

    const denied = harness(async () => ok({ code: 'FORBIDDEN' }, 403));
    await expectCode(denied.client.getMe(), 'FORBIDDEN');
    expect(denied.request).toHaveBeenCalledTimes(1);
  });

  it('does not retry keyed writes on 429/5xx/network: exactly 1 attempt and 1 key even with maxRetries=2', async () => {
    const sleep = vi.fn(async () => undefined);
    const { client, request } = harness(async () => ({ status: 429, headers: { 'retry-after': '2' }, data: { code: 'RATE_LIMITED' } }), { sleep });
    await expectCode(client.releaseClaim('tender-1', { idempotencyKey: 'replay-1' }), 'RATE_LIMITED');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0].idempotencyKey).toBe('replay-1');
    expect(sleep).not.toHaveBeenCalled();

    const failed = harness(async () => ok({}, 500), { maxRetries: 1, sleep: async () => undefined });
    await expectCode(failed.client.claimTender('tender-1'), 'INTERNAL_ERROR');
    expect(failed.request).toHaveBeenCalledTimes(1);

    const network = harness(async () => { throw new Error('connection refused'); }, { sleep: async () => undefined });
    await expectCode(network.client.claimTender('tender-1'), 'TRANSPORT_ERROR');
    expect(network.request).toHaveBeenCalledTimes(1);
  });

  it('does not retry cancelled requests', async () => {
    const controller = new AbortController();
    controller.abort('user navigated away');
    const cancelled = harness();
    const error = await expectCode(cancelled.client.listTenders({}, { signal: controller.signal }), 'CANCELLED');
    expect(error.cause).toBe('user navigated away');
    expect(cancelled.request).not.toHaveBeenCalled();
  });

  it('aborts a pending retry without issuing another transport request', async () => {
    const controller = new AbortController();
    const sleep = vi.fn(async (_ms: number, signal?: AbortSignal) => {
      controller.abort();
      signal?.throwIfAborted();
    });
    const { client, request } = harness(async () => ok({}, 500), { sleep });
    await expectCode(client.getMe({ signal: controller.signal }), 'CANCELLED');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('maps non-HTTP transport failures and never retries after cancellation', async () => {
    const { client, request } = harness(async () => { throw new Error('connection refused'); });
    const error = await expectCode(client.getUsage(), 'TRANSPORT_ERROR');
    expect(error.retryable).toBe(true);
    expect(request).toHaveBeenCalledTimes(3);
  });
});
