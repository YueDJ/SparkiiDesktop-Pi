import { describe, expect, it } from 'vitest';
import {
  TenderRadarClient,
  TenderRadarError,
  attachmentVersionKey,
  normalizeAnnotationImportResult,
  normalizeCurrentUser,
  normalizeTender,
  normalizeTimelineItem,
  resolveCapabilities,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '../src/tender-radar/index.js';
import { buildTenderSearchQuery, tenderSearchCursorKind } from '../src/tender-radar/search.js';

function ok<T>(data: T, status = 200, headers: Record<string, string> = {}): TenderRadarTransportResponse<T> {
  return { status, headers: { 'content-type': 'application/json', ...headers }, data };
}

function harness(handler: (request: TenderRadarTransportRequest) => TenderRadarTransportResponse<unknown> | Promise<TenderRadarTransportResponse<unknown>>) {
  const requests: TenderRadarTransportRequest[] = [];
  const transport: TenderRadarTransport = {
    request: (async <T>(request: TenderRadarTransportRequest) => {
      requests.push(request);
      return await handler(request) as TenderRadarTransportResponse<T>;
    }) as TenderRadarTransport['request'],
    subscribe: () => (async function* () {})() as AsyncIterable<never>,
  };
  return { client: new TenderRadarClient({ transport, maxRetries: 0 }), requests };
}

const LEGACY_TENDER = {
  id: 'T-legacy', title: '旧服务端商机', kind: 'announcement', buyer: '采购人', region: '广州',
  category: '直饮水', deadline: '2027-01-01', publishedAt: '2026-12-01T00:00:00+08:00',
  updatedAt: '2026-12-01T00:00:00+08:00', version: 3, sources: [], summary: '',
};

async function caught(promise: Promise<unknown>): Promise<TenderRadarError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TenderRadarError) return error;
    throw error;
  }
  throw new Error('expected TenderRadarError');
}

describe('P1-7 §10.2 #1 old responses missing new fields stay legacy (no fabricated 0/empty, no sync state)', () => {
  it('missing lifecycle fields stay absent; legacy list/detail render without inventing 0/false values', async () => {
    const { client } = harness((request) => {
      if (request.path === '/v1/tenders') return ok({ items: [LEGACY_TENDER], page: { hasMore: false, total: 0 }, counts: { all: 0 } });
      return ok({ ...LEGACY_TENDER, attachments: [], versions: [] });
    });
    const list = await client.listTenders({ limit: 100 });
    const item = list.items[0]!;
    for (const key of ['revision', 'contentVersion', 'attachmentsVersion', 'archiveState', 'archivedAt', 'archiveReason', 'annotationCount']) {
      expect(item as unknown as Record<string, unknown>, key).not.toHaveProperty(key);
    }
    const detail = normalizeTender(await client.getTender('T-legacy'));
    expect(detail.title).toBe('旧服务端商机');
    expect(detail as unknown as Record<string, unknown>).not.toHaveProperty('archiveState');
    expect(detail as unknown as Record<string, unknown>).not.toHaveProperty('attachmentsVersion');
  });

  it('#5 attachmentsVersion 0 uses v0; only undefined/null falls back to v<version>', () => {
    expect(attachmentVersionKey({ version: 3, attachmentsVersion: 0 } as never)).toBe('v0');
    expect(attachmentVersionKey({ version: 3, attachmentsVersion: undefined } as never)).toBe('v3');
    expect(attachmentVersionKey({ version: 3, attachmentsVersion: null } as never)).toBe('v3');
  });
});

describe('P1-7 §10.2 #2/#4 legacy write body + Idempotency-Key + 409/404 without current', () => {
  it('#2 old status body only {status}; new body keys [status, note] with note verbatim; no revision/ifMatch in body', async () => {
    const { client, requests } = harness(() => ok({ status: 'following', updatedAt: '2026-12-24T00:00:00+08:00' }));
    await client.updateTenderStatus('T-legacy', { status: 'following' }, { idempotencyKey: 'old-key' });
    expect(requests[0]!.json).toEqual({ status: 'following' });
    expect(Object.keys(requests[0]!.json as Record<string, unknown>)).toEqual(['status']);
    expect(JSON.stringify(requests[0]!.json)).not.toMatch(/revision|ifMatch/);
    await client.updateTenderStatus('T-legacy', { status: 'won', note: '  已中标 ok  ' }, { idempotencyKey: 'new-key' });
    expect(requests[1]!.json).toEqual({ status: 'won', note: '  已中标 ok  ' });
    expect(Object.keys(requests[1]!.json as Record<string, unknown>).sort()).toEqual(['note', 'status']);
  });

  it('#4 old server 409/404 without current: single legacy error, no auto retry/replay, no crash', async () => {
    for (const [status, code, expected] of [[409, 'CONFLICT', 'CONFLICT'], [404, 'NOT_FOUND', 'NOT_FOUND']] as const) {
      const { client, requests } = harness(() => ok({ error: { code, message: '旧语义提示' } }, status));
      const error = await caught(client.claimTender('T-legacy', { idempotencyKey: `old-${code}` }));
      expect(error.code).toBe(expected);
      expect(error.current).toBeUndefined();
      expect(requests).toHaveLength(1);
      expect(error.message).toContain('旧语义提示');
    }
  });

  it('#4 old interface ignores Idempotency-Key: no automatic replay and no client-side dedupe assumption', async () => {
    let posts = 0;
    const { client, requests } = harness((request) => {
      if (request.method === 'POST') {
        posts += 1;
        return ok({ error: { code: 'CONFLICT', message: '重复提交' } }, 409);
      }
      return ok({ error: { code: 'NOT_FOUND', message: 'missing' } }, 404);
    });
    const first = await caught(client.claimTender('T-legacy', { idempotencyKey: 'same-old-key' }));
    expect(first.code).toBe('CONFLICT');
    expect(posts).toBe(1);
    // Retrying the same old write with the same key still reaches the server (old endpoints ignore the key).
    const second = await caught(client.claimTender('T-legacy', { idempotencyKey: 'same-old-key' }));
    expect(second.code).toBe('CONFLICT');
    expect(posts).toBe(2);
    expect(requests.filter((request) => request.method === 'POST').every((request) => request.idempotencyKey === 'same-old-key')).toBe(true);
  });
});

describe('P1-7 §10.2 #6 timeline legacy ids/new kinds + soft-deleted annotation', () => {
  it('keeps old four id namespaces verbatim, preserves new/unknown kinds, keeps payload.deleted', () => {
    for (const [id, kind] of [['version-1', 'published'], ['claim-2', 'claimed'], ['job-3', 'analysis'], ['followup-4', 'status']] as const) {
      expect(normalizeTimelineItem({ id, kind, occurredAt: '2026-12-24T00:00:00+08:00', title: `旧 ${kind}` })).toMatchObject({ id, kind });
    }
    for (const kind of ['annotation', 'feedback', 'analysis', 'export', 'attachment', 'archived', 'restored', 'released']) {
      const item = normalizeTimelineItem({
        id: `${kind}-9`, kind, occurredAt: '2026-12-24T00:00:00+08:00', title: `新 ${kind}`,
        payload: { deleted: true }, visibility: 'team', edited: true,
      });
      expect(item).toMatchObject({ id: `${kind}-9`, kind, payload: { deleted: true } });
    }
    const shared = normalizeTimelineItem({
      id: 'opportunity-5', kind: 'shared', occurredAt: '2026-12-24T00:00:00+08:00', title: '共享',
    });
    expect(shared?.id).toBe('opportunity-5');
    const unknown = normalizeTimelineItem({ id: 'custom-1', kind: 'something-new', title: '未知', occurredAt: '' });
    expect(unknown).toMatchObject({ id: 'custom-1', kind: 'something-new' });
  });
});

describe('P1-7 §10.2 #51 / legacy capability detection + per-bit gates + search query shapes', () => {
  it('old /v1/me without capabilities is legacy even when the tender list is empty; full capabilities are not legacy with empty list', async () => {
    const legacyMe = { userId: 'u1', displayName: '张三', tenantId: 't1', roles: ['sales'], permissions: [] };
    const { client: legacyClient, requests } = harness((request) => {
      if (request.path === '/v1/me') return ok(legacyMe);
      if (request.path === '/v1/tenders') return ok({ items: [], page: { hasMore: false, total: 0 } });
      if (request.path === '/v1/tenders/delta') return ok({ error: { code: 'NOT_FOUND', message: 'stub' } }, 404);
      return ok({});
    });
    const oldMe = await legacyClient.getMe();
    expect('capabilities' in oldMe).toBe(false);
    expect(resolveCapabilities(oldMe)).toMatchObject({ legacy: true, enabled: { lifecycle: false, delta: false, annotations: false, writeIdempotency: false } });
    const emptyList = await legacyClient.listTenders({ limit: 100 });
    expect(emptyList.items).toEqual([]);
    // The empty list must not reclassify the server; capability detection reads /v1/me only.
    expect(resolveCapabilities(await legacyClient.getMe()).legacy).toBe(true);
    expect(requests.some((request) => request.path === '/v1/tenders/delta')).toBe(false);

    const full = normalizeCurrentUserWithCapabilities();
    expect(resolveCapabilities(full)).toMatchObject({
      legacy: false,
      enabled: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true },
    });
    for (const disabled of ['lifecycle', 'delta', 'annotations', 'writeIdempotency'] as const) {
      const partial = normalizeCurrentUserWithCapabilities({
        lifecycle: disabled !== 'lifecycle', delta: disabled !== 'delta',
        annotations: disabled !== 'annotations', writeIdempotency: disabled !== 'writeIdempotency',
      });
      const report = resolveCapabilities(partial);
      expect(report.legacy, disabled).toBe(false);
      expect(report.enabled[disabled], disabled).toBe(false);
      for (const other of ['lifecycle', 'delta', 'annotations', 'writeIdempotency'] as const) {
        if (other !== disabled) expect(report.enabled[other], `${disabled}/${other}`).toBe(true);
      }
    }
  });

  it('#3/#51 legacy list query has no archiveState/buyer/deadlineFrom/deadlineTo; explicit active stays offset with old params', () => {
    const legacy = buildTenderSearchQuery({ q: '水', buyer: '采购人', deadlineFrom: '2026-12-01', archiveState: 'archived', legacy: true, scope: 'private', limit: 50 });
    expect(legacy).toEqual({ limit: 50, q: '水', scope: 'mine' });
    const qOnly = buildTenderSearchQuery({ q: '水', limit: 50 });
    expect(qOnly).toEqual({ limit: 50, q: '水' });
    expect(tenderSearchCursorKind({ archiveState: 'active', buyer: '', deadlineFrom: '', deadlineTo: '' })).toBe('offset');
    const active = buildTenderSearchQuery({ archiveState: 'active', cursor: 'o:50', cursorKind: 'offset', limit: 50 });
    expect(active).toMatchObject({ archiveState: 'active', cursor: 'o:50' });
    const keyset = buildTenderSearchQuery({ archiveState: 'archived', cursor: 'opaque', cursorKind: 'offset', limit: 50 });
    // Mixing cursor families drops the cursor instead of forwarding it.
    expect(keyset).not.toHaveProperty('cursor');
    expect(keyset.archiveState).toBe('archived');
  });
});

describe('P1-7 import revision parsing rejects empty/invalid values', () => {
  it('tenderRevisions drops empty-string/negative/float revisions instead of coercing empty to 0', () => {
    const parsed = normalizeAnnotationImportResult({
      imported: 1,
      importedItems: [{ sourceLocalId: 'n1', tenderId: 'T1', id: 'a1' }],
      skipped: [],
      tenderRevisions: [
        { tenderId: 'T-empty', revision: '' },
        { tenderId: 'T-neg', revision: -1 },
        { tenderId: 'T-float', revision: 1.5 },
        { tenderId: 'T-ok', revision: 7 },
        { tenderId: 'T-str', revision: ' 9 ' },
      ],
      revision: 9,
    });
    expect(parsed.tenderRevisions).toEqual([{ tenderId: 'T-ok', revision: 7 }, { tenderId: 'T-str', revision: 9 }]);
  });
});

function normalizeCurrentUserWithCapabilities(overrides?: Record<string, boolean>) {
  return normalizeCurrentUser({
    userId: 'u1', tenantId: 't1', roles: ['sales'], permissions: [],
    ...(overrides ? { capabilities: overrides } : { capabilities: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true } }),
  });
}
