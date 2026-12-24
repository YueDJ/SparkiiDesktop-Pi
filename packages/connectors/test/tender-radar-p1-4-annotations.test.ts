import { describe, expect, it, vi } from 'vitest';
import {
  TenderRadarClient, TenderRadarError,
  type TenderRadarTransport, type TenderRadarTransportRequest, type TenderRadarTransportResponse,
} from '../src/tender-radar/index.js';

function harness(respond: (request: TenderRadarTransportRequest, attempt: number) => Promise<TenderRadarTransportResponse<unknown>> | TenderRadarTransportResponse<unknown>) {
  const requests: TenderRadarTransportRequest[] = [];
  const request = vi.fn(async (input: TenderRadarTransportRequest) => {
    requests.push(input);
    return respond(input, requests.length);
  });
  const transport: TenderRadarTransport = {
    request: request as unknown as TenderRadarTransport['request'],
    subscribe: () => ({ async *[Symbol.asyncIterator]() { /* unused */ } }),
  };
  const client = new TenderRadarClient({ transport, generateIdempotencyKey: () => 'generated-key', sleep: async () => undefined, maxRetries: 2 });
  return { client, requests, request };
}

const annotation = (overrides: Record<string, unknown> = {}) => ({
  id: 'ann_1', tenderId: 'T/1', authorId: 'u1', authorName: '张三', body: '正文',
  visibility: 'team', createdAt: '2026-12-25T10:00:00+08:00', updatedAt: '2026-12-25T10:00:00+08:00',
  editedAt: null, source: 'platform', canEdit: true,
  revision: 7, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active', archivedAt: null, archiveReason: null,
  ...overrides,
});

describe('P1-4 connector annotations client', () => {
  it('listAnnotations defaults to contract limit=50, accepts limit=100+cursor and normalizes items/page', async () => {
    const { client, requests } = harness(() => ({
      status: 200, headers: {},
      data: { items: [annotation()], page: { hasMore: true, cursor: 'next-cursor' } },
    }));
    const first = await client.listAnnotations('T/1');
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({ id: 'ann_1', tenderId: 'T/1', canEdit: true, visibility: 'team' });
    expect(first.page).toEqual({ hasMore: true, cursor: 'next-cursor' });
    expect(requests[0]).toMatchObject({ method: 'GET', path: '/v1/tenders/T%2F1/annotations' });
    expect(requests[0]!.query).toEqual({ limit: 50 });

    await client.listAnnotations('T/1', { limit: 100, cursor: 'c-1' });
    expect(requests[1]!.query).toEqual({ limit: 100, cursor: 'c-1' });
    for (const bad of [{ limit: 0 }, { limit: 101 }, { cursor: '' }]) {
      let caught: unknown;
      try { await client.listAnnotations('T/1', bad); } catch (error) { caught = error; }
      expect(caught).toMatchObject({ code: 'VALIDATION_ERROR' });
    }
  });

  it('create/update/delete/import map methods, bodies, ids and return normalized payloads with lifecycle echo', async () => {
    const { client, requests } = harness((input) => {
      if (input.method === 'POST' && input.path === '/v1/tenders/T%2F1/annotations') {
        return { status: 201, headers: {}, data: annotation() };
      }
      if (input.method === 'PATCH' && input.path === '/v1/annotations/ann_1') {
        return { status: 200, headers: {}, data: annotation({ body: '改过', editedAt: '2026-12-25T11:00:00+08:00', revision: 8 }) };
      }
      if (input.method === 'DELETE' && input.path === '/v1/annotations/ann_1') {
        return { status: 200, headers: {}, data: { id: 'ann_1', deletedAt: '2026-12-25T12:00:00+08:00', revision: 9 } };
      }
      if (input.method === 'POST' && input.path === '/v1/annotations/import') {
        return {
          status: 200, headers: {},
          data: {
            imported: 2,
            importedItems: [
              { sourceLocalId: 'note-1', tenderId: 'T1', id: 'ann_i1' },
              { sourceLocalId: 'note-2', tenderId: 'T2', id: 'ann_i2' },
            ],
            skipped: [{ sourceLocalId: 'note-3', reason: 'duplicate', existingId: 'ann_old' }],
            tenderRevisions: [{ tenderId: 'T1', revision: 21 }, { tenderId: 'T2', revision: 31 }],
            revision: 99,
          },
        };
      }
      throw new Error('unexpected request');
    });

    const created = await client.createAnnotation('T/1', { body: '正文', visibility: 'team' }, { ifMatch: 'W/"6"', idempotencyKey: 'create-key' });
    expect(created).toMatchObject({ id: 'ann_1', revision: 7, contentVersion: 2, attachmentsVersion: 3, archiveState: 'active' });
    expect(requests[0]).toMatchObject({
      method: 'POST', path: '/v1/tenders/T%2F1/annotations', json: { body: '正文', visibility: 'team' },
      idempotencyKey: 'create-key', headers: { 'If-Match': 'W/"6"' },
    });

    const updated = await client.updateAnnotation('ann_1', { body: '改过' }, { ifMatch: 'W/"7"', idempotencyKey: 'edit-key' });
    expect(updated).toMatchObject({ id: 'ann_1', body: '改过', revision: 8, editedAt: '2026-12-25T11:00:00+08:00' });
    expect(requests[1]).toMatchObject({
      method: 'PATCH', path: '/v1/annotations/ann_1', json: { body: '改过' },
      idempotencyKey: 'edit-key', headers: { 'If-Match': 'W/"7"' },
    });

    const deleted = await client.deleteAnnotation('ann_1', { ifMatch: 'W/"8"', idempotencyKey: 'delete-key' });
    expect(deleted).toMatchObject({ id: 'ann_1', deletedAt: '2026-12-25T12:00:00+08:00', revision: 9 });
    expect(requests[2]).toMatchObject({
      method: 'DELETE', path: '/v1/annotations/ann_1', idempotencyKey: 'delete-key', headers: { 'If-Match': 'W/"8"' },
    });
    expect(requests[2]!.json).toBeUndefined();

    const imported = await client.importAnnotations({
      items: [
        { tenderId: 'T1', sourceLocalId: 'note-1', body: '一', createdAt: '2026-12-25T10:00:00Z' },
        { tenderId: 'T2', sourceLocalId: 'note-2', body: '二', createdAt: '2026-12-25T10:00:00Z' },
      ],
    }, { idempotencyKey: 'import-key' });
    expect(imported).toEqual({
      imported: 2,
      importedItems: [
        { sourceLocalId: 'note-1', tenderId: 'T1', id: 'ann_i1' },
        { sourceLocalId: 'note-2', tenderId: 'T2', id: 'ann_i2' },
      ],
      skipped: [{ sourceLocalId: 'note-3', reason: 'duplicate', existingId: 'ann_old' }],
      tenderRevisions: [{ tenderId: 'T1', revision: 21 }, { tenderId: 'T2', revision: 31 }],
      revision: 99,
    });
    expect(requests[3]).toMatchObject({ method: 'POST', path: '/v1/annotations/import', idempotencyKey: 'import-key' });
    expect(requests[3]!.headers).toBeUndefined();
  });

  it('annotation writes never auto-retry 429/5xx/network (exactly 1 attempt, 1 key) and preserve new error codes/current', async () => {
    const sleep = vi.fn(async () => undefined);
    const calls: TenderRadarTransportRequest[] = [];
    const transport: TenderRadarTransport = {
      request: (async (input: TenderRadarTransportRequest) => {
        calls.push(input);
        return { status: 409, headers: {}, data: { error: { code: 'REVISION_CONFLICT', message: 'stale', current: {
          id: 'T1', revision: 9, contentVersion: 1, attachmentsVersion: 1, archiveState: 'active',
          archivedAt: null, archiveReason: null, deadline: null, followUpStatus: 'new', claimedBy: '',
          title: '商机', updatedAt: '2026-12-25T10:00:00+08:00', deletedAt: null,
        } } } };
      }) as TenderRadarTransport['request'],
      subscribe: () => ({ async *[Symbol.asyncIterator]() { /* unused */ } }),
    };
    const client = new TenderRadarClient({ transport, sleep, maxRetries: 2 });
    let caught: unknown;
    try {
      await client.createAnnotation('T1', { body: 'x' }, { ifMatch: 'W/"5"', idempotencyKey: 'same-key' });
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(TenderRadarError);
    expect(caught).toMatchObject({ code: 'REVISION_CONFLICT', status: 409, current: { revision: 9 } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.idempotencyKey).toBe('same-key');

    let networkAttempts = 0;
    const networkClient = new TenderRadarClient({
      transport: {
        request: (async () => { networkAttempts += 1; throw new Error('connection refused'); }) as unknown as TenderRadarTransport['request'],
        subscribe: () => ({ async *[Symbol.asyncIterator]() { /* unused */ } }),
      },
      sleep,
      maxRetries: 2,
    });
    await expect(networkClient.updateAnnotation('ann_1', { body: 'x' }, { ifMatch: 'W/"5"', idempotencyKey: 'net-key' }))
      .rejects.toMatchObject({ code: 'TRANSPORT_ERROR' });
    expect(networkAttempts).toBe(1);
  });
});
