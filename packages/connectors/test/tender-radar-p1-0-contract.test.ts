import { describe, expect, it, vi } from 'vitest';
import {
  TenderRadarClient,
  TenderRadarError,
  attachmentVersionKey,
  formatIfMatch,
  isValidIdempotencyKey,
  isValidIfMatch,
  normalizeAnnotation,
  normalizeAnnotationImportResult,
  normalizeAnnotationList,
  normalizeConflictCurrent,
  normalizeCurrentUser,
  normalizeTender,
  normalizeTenderDelta,
  normalizeTimelineItem,
  resolveCapabilities,
  tenderVersion,
  type Tender,
  type TenderRadarTransport,
  type TenderRadarTransportRequest,
  type TenderRadarTransportResponse,
} from '../src/tender-radar/index.js';

function ok<T>(data: T, status = 200): TenderRadarTransportResponse<T> {
  return { status, headers: { 'content-type': 'application/json' }, data };
}

function harness(handler: (request: TenderRadarTransportRequest, attempt: number) => Promise<TenderRadarTransportResponse<unknown>>) {
  const requests: TenderRadarTransportRequest[] = [];
  const request = vi.fn(async <T>(input: TenderRadarTransportRequest): Promise<TenderRadarTransportResponse<T>> => {
    requests.push(input);
    return await handler(input, requests.length) as TenderRadarTransportResponse<T>;
  });
  const transport: TenderRadarTransport = {
    request: <T>(input: TenderRadarTransportRequest) => request(input) as Promise<TenderRadarTransportResponse<T>>,
    subscribe: () => (async function* () {})() as AsyncIterable<never>,
  };
  const client = new TenderRadarClient({ transport, generateIdempotencyKey: () => 'generated-key', retryDelayMs: 1 });
  return { client, request, requests };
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

function caughtSync(action: () => unknown): TenderRadarError {
  try {
    action();
    throw new Error('expected rejection');
  } catch (error) {
    expect(error).toBeInstanceOf(TenderRadarError);
    return error as TenderRadarError;
  }
}

const CURRENT_KEYS = [
  'id', 'revision', 'contentVersion', 'attachmentsVersion', 'archiveState',
  'archivedAt', 'archiveReason', 'deadline', 'followUpStatus', 'claimedBy',
  'title', 'updatedAt', 'deletedAt',
].sort();

const CONFLICT_CURRENT = {
  id: 'T-1',
  revision: 123,
  contentVersion: 2,
  attachmentsVersion: 4,
  archiveState: 'active',
  archivedAt: null,
  archiveReason: null,
  deadline: '2027-01-15T00:00:00+08:00',
  followUpStatus: 'following',
  claimedBy: 'user-123',
  title: '商机标题',
  updatedAt: '2026-12-24T18:00:00+08:00',
  deletedAt: null,
  // P1 contract forbids display-name fields on the error path.
  claimedByName: '必须是本地解析，不走 current',
};

const LEGACY_TENDER = {
  id: 'T-legacy', title: '旧服务端商机', kind: 'announcement', buyer: '采购人', region: '广州',
  category: '直饮水', publishedAt: '2026-11-01T00:00:00+08:00', updatedAt: '2026-11-02T00:00:00+08:00',
  version: 3, sources: [], summary: '旧响应', hasDetail: false, privacy: 'team',
};

describe('P1-0 ① old responses keep rendering and attachment keys fall back', () => {
  it('P1-0 ① old Tender without new fields: no invented defaults, no error, attachment key v<version>', () => {
    const legacy = normalizeTender(LEGACY_TENDER);
    expect(legacy.title).toBe('旧服务端商机');
    expect('revision' in legacy).toBe(false);
    expect('contentVersion' in legacy).toBe(false);
    expect('attachmentsVersion' in legacy).toBe(false);
    expect('archiveState' in legacy).toBe(false);
    expect('archivedAt' in legacy).toBe(false);
    expect('archiveReason' in legacy).toBe(false);
    expect('annotationCount' in legacy).toBe(false);
    // fallback key is v<version>, never v<revision> (which is absent) or a fabricated default.
    expect(attachmentVersionKey(legacy as Tender)).toBe('v3');
    expect(() => normalizeTender(null)).not.toThrow();
  });

  it('P1-0 ① distinguishes missing fields from explicit null/additive values and drops annotationCount', () => {
    const explicit = normalizeTender({
      ...LEGACY_TENDER,
      revision: 9, contentVersion: 5, attachmentsVersion: 0, archiveState: 'active',
      archivedAt: null, archiveReason: null, annotationCount: 7,
    });
    expect(explicit.revision).toBe(9);
    expect(explicit.contentVersion).toBe(5);
    expect(explicit.attachmentsVersion).toBe(0);
    expect(explicit.archiveState).toBe('active');
    expect(explicit.archivedAt).toBeNull();
    expect(explicit.archiveReason).toBeNull();
    expect('annotationCount' in explicit).toBe(false);
    expect(attachmentVersionKey(explicit)).toBe('v0');

    const legacyEmpty = normalizeTender({ ...LEGACY_TENDER, annotationCount: 12 });
    expect(legacyEmpty.archiveState).toBeUndefined();
    expect(legacyEmpty.archivedAt).toBeUndefined();
    expect((legacyEmpty as unknown as Record<string, unknown>).annotationCount).toBeUndefined();
  });

  it('P1-0 ① attachmentsVersion 0 uses v0; only undefined/null falls back to v<version>', () => {
    expect(attachmentVersionKey({ version: 3, attachmentsVersion: 0 })).toBe('v0');
    expect(attachmentVersionKey({ version: 3, attachmentsVersion: 2 })).toBe('v2');
    expect(attachmentVersionKey({ version: 3 })).toBe('v3');
    expect(attachmentVersionKey({ version: 3, attachmentsVersion: null as unknown as number })).toBe('v3');
  });

  it('P1-0 ① old list response passes through normalizeTenderList and new filters are additive query params', async () => {
    const { client, requests } = harness(async () => ok({ items: [LEGACY_TENDER], page: { hasMore: false } }));
    const list = await client.listTenders({ limit: 100 });
    expect(list.items[0]?.title).toBe('旧服务端商机');
    expect(requests[0]?.query).toEqual({ limit: 100 });
    expect(requests[0]?.query).not.toHaveProperty('archiveState');
    await client.listTenders({ limit: 20, archiveState: 'archived', buyer: '采购人', deadlineFrom: '2026-12-01', deadlineTo: '2026-12-31' });
    expect(requests[1]?.query).toEqual({
      limit: 20, archiveState: 'archived', buyer: '采购人', deadlineFrom: '2026-12-01', deadlineTo: '2026-12-31',
    });
  });
});

describe('P1-0 ⑥ analysis tenderVersion comes from contentVersion/version, never revision', () => {
  it('P1-0 ⑥ helper and createAnalysis body use contentVersion (fallback version) and differ from revision', async () => {
    const tender = { ...LEGACY_TENDER, version: 2, contentVersion: 5, revision: 9 };
    expect(tenderVersion(tender)).toBe(5);
    expect(tenderVersion(tender)).not.toBe(tender.revision);
    expect(tenderVersion({ version: 2, revision: 9 })).toBe(2);

    const { client, requests } = harness(async () => ok({ analysisId: 'A1', tenderId: 'T1', tenderVersion: 5, status: 'queued', cached: false, visibility: 'team' }));
    await client.createAnalysis('T1', { type: 'team', tenderVersion: tenderVersion(tender) }, { idempotencyKey: 'analysis-key' });
    const body = requests[0]?.json as { tenderVersion: number };
    expect(body.tenderVersion).toBe(5);
    expect(body.tenderVersion).not.toBe(9);
  });
});

describe('P1-0 ③ error.current reaches TenderRadarError with the exact contract keys', () => {
  it.each([
    [409, 'REVISION_CONFLICT', '商机已被更新，请刷新后重试'],
    [428, 'PRECONDITION_REQUIRED', '缺少 If-Match 请求头'],
  ] as const)('P1-0 ③ HTTP %s %s carries error.current without display-name fields (no auto replay)', async (status, code, message) => {
    const { client, request } = harness(async () => ({
      status,
      headers: { 'x-request-id': 'req-conflict' },
      data: { error: { code, message, current: CONFLICT_CURRENT } },
    }));
    const error = await caught(client.updateTenderStatus('T-1', { status: 'following' }, { idempotencyKey: 'attempt-key' }));
    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
    expect(error.requestId).toBe('req-conflict');
    expect(error.message).toBe(message);
    expect(error.current).toBeDefined();
    expect(Object.keys(error.current!).sort()).toEqual(CURRENT_KEYS);
    expect(error.current).toMatchObject({
      id: 'T-1', revision: 123, contentVersion: 2, attachmentsVersion: 4,
      archiveState: 'active', archivedAt: null, archiveReason: null,
      deadline: '2027-01-15T00:00:00+08:00', followUpStatus: 'following',
      claimedBy: 'user-123', title: '商机标题', updatedAt: '2026-12-24T18:00:00+08:00', deletedAt: null,
    });
    expect('claimedByName' in (error.current as unknown as Record<string, unknown>)).toBe(false);
    expect(JSON.stringify(error.current)).not.toContain('claimedByName');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('P1-0 ③ old 409 without envelope code/current stays legacy CONFLICT and does not crash', async () => {
    const { client, request } = harness(async () => ({
      status: 409, headers: {}, data: { error: { code: 'CONFLICT', message: '已被他人认领' } },
    }));
    const error = await caught(client.claimTender('T-1', { idempotencyKey: 'old-key' }));
    expect(error.code).toBe('CONFLICT');
    expect(error.current).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('P1-0 ③ normalizeConflictCurrent whitelist also protects manually constructed errors', () => {
    const normalized = normalizeConflictCurrent(CONFLICT_CURRENT);
    expect(Object.keys(normalized!).sort()).toEqual(CURRENT_KEYS);
    const error = new TenderRadarError('REVISION_CONFLICT', 'x', { status: 409, current: CONFLICT_CURRENT });
    expect(Object.keys(error.current!).sort()).toEqual(CURRENT_KEYS);
    expect(error.current).not.toHaveProperty('claimedByName');
  });
});

describe('P1-0 timeline, delta and annotation contract decoders', () => {
  it('P1-0 timeline keeps old id namespaces verbatim and accepts new/unknown kinds without dropping rows', () => {
    const oldIds = [
      ['version-11', 'published'],
      ['claim-22', 'claimed'],
      ['job-33', 'analysis'],
      ['followup-44', 'status'],
    ] as const;
    for (const [id, kind] of oldIds) {
      const item = normalizeTimelineItem({ id, kind, occurredAt: '2026-12-24T18:00:00+08:00', title: `旧事件 ${kind}` });
      expect(item?.id).toBe(id);
      expect(item?.kind).toBe(kind);
    }
    const newKinds = [
      ['claim-release-1', 'released'], ['annotation-2', 'annotation'], ['feedback-3', 'feedback'],
      ['analysis-4', 'analysis'], ['export-5', 'export'], ['attachment-6', 'attachment'],
      ['audit-7', 'archived'], ['audit-8', 'restored'], ['opportunity-9', 'shared'],
    ] as const;
    for (const [id, kind] of newKinds) {
      const item = normalizeTimelineItem({
        id, kind, occurredAt: '2026-12-24T18:00:00+08:00', title: `新事件 ${kind}`,
        edited: true, visibility: 'team', payload: { deleted: true, annotationId: 'ann_1' },
      });
      expect(item).toMatchObject({
        id, kind, edited: true, visibility: 'team',
        payload: { deleted: true, annotationId: 'ann_1' },
      });
    }
    // Negative fixture: an unknown kind is preserved as a neutral row instead of disappearing.
    const unknown = normalizeTimelineItem({
      id: 'custom-10', kind: 'unknown-kind', occurredAt: '2026-12-24T18:00:00+08:00', title: '时间线事件', payload: { deleted: true },
    });
    expect(unknown).toMatchObject({ id: 'custom-10', kind: 'unknown-kind', title: '其他动态', payload: { deleted: true } });
    const fallback = normalizeTimelineItem({ id: 'x', kind: 'annotation-1', title: '  ' });
    expect(fallback).toMatchObject({ id: 'x', kind: 'annotation-1', title: '其他动态' });
    expect(fallback).not.toBeNull();
    const unknownNoTitle = normalizeTimelineItem({ id: 'y1', kind: 'brand-new', occurredAt: '2026-12-24T18:00:00+08:00', actor: 'u1' });
    expect(unknownNoTitle).toMatchObject({ id: 'y1', kind: 'brand-new', title: '其他动态', actor: 'u1' });
    const unknownWithTitle = normalizeTimelineItem({ id: 'y', kind: 'brand-new', title: '未来事件', occurredAt: '2026-12-24T18:00:00+08:00', actor: 'u1', payload: { a: 1 } });
    expect(unknownWithTitle).toMatchObject({ id: 'y', kind: 'brand-new', title: '其他动态', actor: 'u1', payload: { a: 1 } });
    expect(JSON.stringify(unknownWithTitle)).not.toContain('未来事件');
  });

  it('P1-0 normalizeTenderDelta keeps removed/nextCursor/hasMore/syncToken and unknown reason is neutral', () => {
    const delta = normalizeTenderDelta({
      items: [{ ...LEGACY_TENDER, revision: 8, archiveState: 'archived', archivedAt: '2026-12-01T00:00:00+08:00', archiveReason: 'manual' }],
      removed: [
        { id: 'T-del', reason: 'deleted', revision: 10 },
        { id: 'T-reject', reason: 'band_reject', revision: 11 },
        { id: 'T-future', reason: 'something_new', revision: 12 },
        { reason: 'deleted', revision: 13 },
      ],
      nextCursor: 'opaque-next',
      hasMore: true,
      syncToken: null,
    });
    expect(delta.items[0]).toMatchObject({ id: 'T-legacy', revision: 8, archiveState: 'archived', archiveReason: 'manual' });
    expect(delta.removed).toEqual([
      { id: 'T-del', reason: 'deleted', revision: 10 },
      { id: 'T-reject', reason: 'band_reject', revision: 11 },
      { id: 'T-future', reason: 'unknown', revision: 12 },
    ]);
    expect(delta.nextCursor).toBe('opaque-next');
    expect(delta.hasMore).toBe(true);
    expect(delta.syncToken).toBeNull();

    const empty = normalizeTenderDelta(null);
    expect(empty).toEqual({ items: [], removed: [], nextCursor: null, hasMore: false, syncToken: null });

    const { client, requests } = harness(async () => ok({ items: [], removed: [], nextCursor: null, hasMore: false, syncToken: 'tok-1' }));
    return client.getTenderDelta({ since: 'tok-0', includeReject: false, archiveState: 'all', limit: 100 }).then((page) => {
      expect(page.syncToken).toBe('tok-1');
      expect(requests[0]).toMatchObject({
        method: 'GET', path: '/v1/tenders/delta',
        query: { since: 'tok-0', includeReject: 0, archiveState: 'all', limit: 100 },
      });
    });
  });

  it('P1-0 annotations and import response keep importedItems/skipped.existingId/tenderRevisions; revision is only a hint', () => {
    const annotation = normalizeAnnotation({
      id: 'ann_1', tenderId: 'T-1', authorId: 'u1', authorName: '张三', body: '批注正文',
      visibility: 'team', createdAt: '2026-12-24T18:00:00+08:00', updatedAt: '2026-12-24T18:00:00+08:00',
      editedAt: null, source: 'platform', canEdit: true, anchor: 'must-not-keep', basedOn: 1,
    });
    expect(annotation).toEqual({
      id: 'ann_1', tenderId: 'T-1', authorId: 'u1', authorName: '张三', body: '批注正文',
      visibility: 'team', createdAt: '2026-12-24T18:00:00+08:00', updatedAt: '2026-12-24T18:00:00+08:00',
      editedAt: null, source: 'platform', canEdit: true,
    });
    expect(annotation).not.toHaveProperty('anchor');
    expect(annotation).not.toHaveProperty('basedOn');

    const list = normalizeAnnotationList({
      items: [annotation, { id: 'ann_bad' }],
      page: { hasMore: true, cursor: 'c1' },
    });
    expect(list.items).toHaveLength(1);
    expect(list.page).toEqual({ hasMore: true, cursor: 'c1' });

    const imported = normalizeAnnotationImportResult({
      imported: 2,
      importedItems: [
        { sourceLocalId: 'note-a', tenderId: 'T-1', id: 'ann_a' },
        { sourceLocalId: 'note-b', tenderId: 'T-2', id: 'ann_b' },
      ],
      skipped: [
        { sourceLocalId: 'note-c', tenderId: 'T-1', reason: 'duplicate', existingId: 'ann_old' },
        { sourceLocalId: 'note-d', reason: 'tender_deleted' },
      ],
      tenderRevisions: [{ tenderId: 'T-1', revision: 21 }, { tenderId: 'T-2', revision: 25 }],
      revision: 25,
    });
    expect(imported.imported).toBe(2);
    expect(imported.importedItems.map((item) => item.sourceLocalId)).toEqual(['note-a', 'note-b']);
    expect(imported.skipped[0]).toEqual({ sourceLocalId: 'note-c', tenderId: 'T-1', reason: 'duplicate', existingId: 'ann_old' });
    expect(imported.tenderRevisions).toEqual([{ tenderId: 'T-1', revision: 21 }, { tenderId: 'T-2', revision: 25 }]);
    expect(imported.revision).toBe(25);
    // Top-level revision is 25 (hint), but T-1's own backfill revision remains 21.
    expect(imported.tenderRevisions.find((row) => row.tenderId === 'T-1')?.revision).not.toBe(imported.revision);
  });
});

describe('P1-0 ⑧ /v1/me capabilities: missing = legacy; partial false bits are per-path disable', () => {
  it('P1-0 ⑧ old /v1/me without capabilities is legacy and does not probe /delta (JSON 404 stub untouched)', async () => {
    const legacyMe = { userId: 'u1', displayName: '张三', tenantId: 't1', roles: ['sales'], permissions: [] };
    const legacyServer = vi.fn(async (request: TenderRadarTransportRequest) => {
      if (request.path === '/v1/me') return ok(legacyMe);
      if (request.path === '/v1/tenders/delta') return ok({ error: { code: 'NOT_FOUND', message: 'tender not found' } }, 404);
      return ok({ items: [LEGACY_TENDER], page: { hasMore: false } });
    });
    const transport: TenderRadarTransport = {
      request: legacyServer as TenderRadarTransport['request'],
      subscribe: () => (async function* () {})() as AsyncIterable<never>,
    };
    const client = new TenderRadarClient({ transport });
    const me = await client.getMe();
    expect('capabilities' in me).toBe(false);
    const report = resolveCapabilities(me);
    expect(report.legacy).toBe(true);
    expect(report.capabilities).toBeUndefined();
    expect(report.enabled).toEqual({ lifecycle: false, delta: false, annotations: false, writeIdempotency: false });
    await client.listTenders({ limit: 100 });
    expect(legacyServer.mock.calls.some(([request]) => request.path === '/v1/tenders/delta')).toBe(false);
  });

  it('P1-0 ⑧ full and partial capabilities parse four booleans; individual false is not legacy', async () => {
    const full = normalizeCurrentUser({
      userId: 'u1', tenantId: 't1', roles: ['sales'],
      capabilities: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true },
    });
    expect(full.capabilities).toEqual({ lifecycle: true, delta: true, annotations: true, writeIdempotency: true });
    expect(resolveCapabilities(full)).toMatchObject({
      legacy: false,
      enabled: { lifecycle: true, delta: true, annotations: true, writeIdempotency: true },
    });

    for (const disabled of ['lifecycle', 'delta', 'annotations', 'writeIdempotency'] as const) {
      const partial = normalizeCurrentUser({
        userId: 'u1', tenantId: 't1', roles: ['sales'],
        capabilities: {
          lifecycle: disabled !== 'lifecycle',
          delta: disabled !== 'delta',
          annotations: disabled !== 'annotations',
          writeIdempotency: disabled !== 'writeIdempotency',
        },
      });
      const report = resolveCapabilities(partial);
      expect(report.legacy).toBe(false);
      expect(report.capabilities?.[disabled]).toBe(false);
      for (const other of ['lifecycle', 'delta', 'annotations', 'writeIdempotency'] as const) {
        if (other !== disabled) expect(report.enabled[other]).toBe(true);
      }
    }

    const withModifier = (capabilities: unknown) => ({ userId: 'u1', displayName: '', tenantId: 't1', roles: ['sales'], permissions: [], ...(capabilities === undefined ? {} : { capabilities }) });
    expect(resolveCapabilities(withModifier(undefined)).legacy).toBe(true);
    expect(resolveCapabilities(withModifier(null)).legacy).toBe(true);
    expect(resolveCapabilities(withModifier({})).legacy).toBe(false);
    expect(resolveCapabilities(withModifier({ lifecycle: 'yes', delta: 1, annotations: true, writeIdempotency: false })).enabled)
      .toEqual({ lifecycle: false, delta: false, annotations: true, writeIdempotency: false });
  });
});

describe('P1-0 ⑦ write headers and local validation', () => {
  it('P1-0 ⑦ passes If-Match and Idempotency-Key headers and keeps the body free of revision/ifMatch fields', async () => {
    const { client, requests } = harness(async () => ok({ status: 'following', updatedAt: '2026-12-24T18:00:00+08:00' }));
    await client.updateTenderStatus('T-1', { status: 'following', note: '结果说明' }, {
      ifMatch: formatIfMatch(7), idempotencyKey: 'key-1',
    });
    const request = requests[0]!;
    expect(request.headers).toEqual({ 'If-Match': 'W/"7"' });
    expect(request.idempotencyKey).toBe('key-1');
    expect(request.json).toEqual({ status: 'following', note: '结果说明' });
    expect(Object.keys(request.json as Record<string, unknown>)).toEqual(['status', 'note']);
    expect(JSON.stringify(request.json)).not.toMatch(/revision|ifMatch/);
    expect(isValidIfMatch('W/"7"')).toBe(true);
    expect(isValidIfMatch('"7"')).toBe(false);
    expect(isValidIfMatch('*')).toBe(false);
    expect(formatIfMatch(7)).toBe('W/"7"');
    expect(() => formatIfMatch(0)).toThrow(TenderRadarError);
  });

  it('P1-0 ⑦ uploadAttachment merges If-Match with Content-Type instead of overwriting headers', async () => {
    const { client, requests } = harness(async () => ok({ uploadId: 'U1', fileId: 'F1' }));
    await client.uploadAttachment(
      { filename: 'a.pdf', contentType: 'application/pdf', bytes: new Uint8Array([1]) },
      { ifMatch: 'W/"3"', idempotencyKey: 'upload-key' },
    );
    expect(requests[0]?.headers).toEqual({ 'If-Match': 'W/"3"', 'Content-Type': 'application/pdf' });
  });

  it('P1-0 ⑦ Idempotency-Key must be 1..128 [A-Za-z0-9._:-]; invalid/too-long is rejected locally', async () => {
    const { client, request } = harness(async () => ok({ status: 'following', updatedAt: '2026-12-24T18:00:00+08:00' }));
    for (const bad of ['', 'a'.repeat(129), 'has space', 'slash/not-allowed', '中文键']) {
      const error = caughtSync(() => client.updateTenderStatus('T-1', { status: 'following' }, { idempotencyKey: bad }));
      expect(error.code).toBe('VALIDATION_ERROR');
    }
    expect(request).not.toHaveBeenCalled();
    expect(isValidIdempotencyKey('a'.repeat(128))).toBe(true);
    expect(isValidIdempotencyKey('a'.repeat(129))).toBe(false);
    await client.updateTenderStatus('T-1', { status: 'following' }, { idempotencyKey: 'a'.repeat(128) });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0].idempotencyKey).toBe('a'.repeat(128));
  });
});
