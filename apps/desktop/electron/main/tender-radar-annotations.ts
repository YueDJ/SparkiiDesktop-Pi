import { normalizeAnnotationImportResult, normalizeConflictCurrent, type AnnotationImportResult } from '@sparkii/connectors';
import type { ConnectorRequest, ConnectorRequestResult } from '../preload/api-types.js';
import type { Runtime } from './runtime.js';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SOURCE_LOCAL_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const CONFLICT_CODES = new Set(['REVISION_CONFLICT', 'TENDER_ARCHIVED', 'TENDER_DELETED', 'PRECONDITION_REQUIRED']);
const REFRESH_CODES = new Set(['REVISION_CONFLICT', 'TENDER_ARCHIVED', 'PRECONDITION_REQUIRED']);

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const fail = (code: string, message: string): ConnectorRequestResult => ({ ok: false, error: { code, message } });
const safeId = (value: unknown): value is string => typeof value === 'string' && SAFE_ID.test(value) && !/^[A-Za-z]:/.test(value);
const exactKeys = (value: Record<string, unknown>, allowed: string[]): boolean => Object.keys(value).every((key) => allowed.includes(key));

export function isValidAnnotationBody(raw: unknown): { ok: true; value: string } | { ok: false; code: string; message: string } {
  if (typeof raw !== 'string') return { ok: false, code: 'VALIDATION_ERROR', message: '批注正文必须是字符串' };
  const value = raw.trim();
  const points = [...value].length;
  const bytes = new TextEncoder().encode(value).length;
  if (points < 1 || points > 20_000 || bytes > 80_000) {
    return { ok: false, code: 'VALIDATION_ERROR', message: '批注正文需为 1–20000 字且不超过 80000 字节' };
  }
  return { ok: true, value };
}

function isRfc3339(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && RFC3339.test(value) && Number.isFinite(Date.parse(value));
}

function decodeSegment(raw: string): string {
  try { return decodeURIComponent(raw); } catch { return ''; }
}

function revisionOf(data: unknown): number | null {
  const raw = object(data);
  const revision = raw?.revision;
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0 ? revision : null;
}

function lifecycleFieldsOf(data: unknown): Record<string, unknown> {
  const raw = object(data);
  if (!raw) return {};
  const fields: Record<string, unknown> = {};
  for (const key of ['revision', 'contentVersion', 'attachmentsVersion', 'archiveState', 'archivedAt', 'archiveReason'] as const) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) fields[key] = raw[key];
  }
  return fields;
}

function accountKeyOf(rt: Runtime | undefined): { ok: true; accountKey: string } | { ok: false; result: ConnectorRequestResult } | undefined {
  if (!rt) return undefined;
  const platform = (rt as unknown as { platform?: { resolveAccount?: () => import('./tender-radar-account.js').RadarAccountResolution } }).platform;
  const resolved = platform && typeof platform.resolveAccount === 'function' ? platform.resolveAccount() : { state: 'local' as const, accountKey: 'local' as const };
  if (resolved.state === 'unconfirmed') return { ok: false, result: fail('IDENTITY_UNCONFIRMED', '当前账号尚未确认，请联网后重试') };
  return { ok: true, accountKey: resolved.accountKey };
}

function annotationCapabilityBlock(rt: Runtime | undefined, accountKey: string, write: boolean): { code: string; message: string } | undefined {
  // No runtime at all (pure unit calls) stays ungated; a runtime without a probe is
  // capability_unknown (never a silent legacy downgrade — production always injects the probe).
  if (!rt) return undefined;
  if (!rt.radarCapabilities) return { code: 'CAPABILITY_UNKNOWN', message: '正在确认平台能力，请稍后重试' };
  const snapshot = rt.radarCapabilities.snapshot(accountKey);
  if (!snapshot.confirmed) return { code: 'CAPABILITY_UNKNOWN', message: '正在确认平台能力，请稍后重试' };
  if (snapshot.state === 'legacy') return { code: 'FORBIDDEN', message: '当前平台不支持团队批注写入' };
  if (snapshot.enabled.annotations !== true) return { code: 'FORBIDDEN', message: '当前平台不支持团队批注写入' };
  if (write && snapshot.enabled.writeIdempotency !== true) return { code: 'FORBIDDEN', message: '当前平台不支持团队批注写入' };
  return undefined;
}

/**
 * P1-4 team annotations renderer actions (desktop design §5.5/§6.1/§6.4):
 * - POST/PATCH/DELETE/import only; GET annotations stays a plain read GET.
 * - `If-Match` is validated/passed through verbatim by the hub; this layer never
 *   replaces it with the cached revision (§5.2 N5).
 * - Import response consumes `importedItems` + per-tender `tenderRevisions` only.
 * - Success backfills the main cache; 409/428 merges `error.current` when present
 *   and refreshes detail at most once (no write replay); 403 stays action-level.
 */
export async function handleTenderRadarAnnotationAction(input: {
  rt?: Runtime;
  action: string;
  request: ConnectorRequest;
  transport: (request: ConnectorRequest) => Promise<ConnectorRequestResult>;
}): Promise<ConnectorRequestResult | undefined> {
  const { rt, action, request, transport } = input;
  if (!['annotation.create', 'annotation.update', 'annotation.delete', 'annotation.import'].includes(action)) return undefined;
  const identity = accountKeyOf(rt);
  if (identity && !identity.ok) return identity.result;
  const accountKey = identity?.accountKey;
  const capabilityBlock = accountKey ? annotationCapabilityBlock(rt, accountKey, true) : undefined;
  if (capabilityBlock) return fail(capabilityBlock.code, capabilityBlock.message);
  const lifecycle = rt?.radarLifecycle;
  let json: Record<string, unknown> | null | undefined = object(request.json);
  let forward: ConnectorRequest = { ...request, action: undefined };
  let parentTenderId: string | undefined;
  let annotationId: string | undefined;
  let requestItems: Array<{ tenderId: string; sourceLocalId: string; body: string; createdAt: string }> = [];

  if (action === 'annotation.create') {
    const match = request.path.match(/^\/v1\/tenders\/([^/]+)\/annotations$/);
    if (request.method !== 'POST' || !match) return fail('INVALID_ARGS', 'invalid annotation create route');
    parentTenderId = decodeSegment(match[1]);
    if (!safeId(parentTenderId)) return fail('INVALID_ARGS', 'invalid tender id');
    if (!json || !exactKeys(json, ['body', 'visibility'])) return fail('INVALID_ARGS', 'invalid annotation body');
    const body = isValidAnnotationBody(json.body);
    if (!body.ok) return fail(body.code, body.message);
    if (json.visibility !== undefined && json.visibility !== 'team') return fail('INVALID_ARGS', 'invalid annotation visibility');
    json = { body: body.value, visibility: 'team' };
  } else if (action === 'annotation.update') {
    const match = request.path.match(/^\/v1\/annotations\/([^/]+)$/);
    if (request.method !== 'PATCH' || !match) return fail('INVALID_ARGS', 'invalid annotation update route');
    annotationId = decodeSegment(match[1]);
    if (!safeId(annotationId)) return fail('INVALID_ARGS', 'invalid annotation id');
    if (!json || !exactKeys(json, ['body'])) return fail('INVALID_ARGS', 'invalid annotation body');
    const body = isValidAnnotationBody(json.body);
    if (!body.ok) return fail(body.code, body.message);
    json = { body: body.value };
    if (lifecycle && accountKey) parentTenderId = lifecycle.findAnnotation(accountKey, annotationId)?.tenderId;
  } else if (action === 'annotation.delete') {
    const match = request.path.match(/^\/v1\/annotations\/([^/]+)$/);
    if (request.method !== 'DELETE' || !match) return fail('INVALID_ARGS', 'invalid annotation delete route');
    annotationId = decodeSegment(match[1]);
    if (!safeId(annotationId)) return fail('INVALID_ARGS', 'invalid annotation id');
    if (request.json !== undefined && (!json || Object.keys(json).length)) return fail('INVALID_ARGS', 'invalid annotation delete body');
    json = undefined;
    if (lifecycle && accountKey) parentTenderId = lifecycle.findAnnotation(accountKey, annotationId)?.tenderId;
  } else {
    if (request.method !== 'POST' || request.path !== '/v1/annotations/import') return fail('INVALID_ARGS', 'invalid annotation import route');
    if (!json || !exactKeys(json, ['items']) || !Array.isArray(json.items)) return fail('INVALID_ARGS', 'invalid annotation import body');
    if (json.items.length < 1 || json.items.length > 200) return fail('INVALID_ARGS', 'annotation import requires 1..200 items');
    const items: Array<{ tenderId: string; sourceLocalId: string; body: string; createdAt: string }> = [];
    for (const entry of json.items) {
      const item = object(entry);
      if (!item || !exactKeys(item, ['tenderId', 'sourceLocalId', 'body', 'createdAt'])
        || !safeId(item.tenderId) || typeof item.sourceLocalId !== 'string' || !SOURCE_LOCAL_ID.test(item.sourceLocalId)
        || !isRfc3339(item.createdAt)) {
        return fail('INVALID_ARGS', 'invalid annotation import item');
      }
      const body = isValidAnnotationBody(item.body);
      if (!body.ok) return fail(body.code, body.message);
      items.push({ tenderId: item.tenderId, sourceLocalId: item.sourceLocalId, body: body.value, createdAt: item.createdAt });
    }
    requestItems = items;
    json = { items };
  }

  forward = {
    ...request,
    ...(json === undefined ? {} : { json }),
    action: undefined,
  };
  if (json === undefined) delete forward.json;
  const result = await transport(forward);
  if (result.ok && lifecycle && accountKey) {
    if (action === 'annotation.create' && parentTenderId) {
      lifecycle.applyWriteResponse(accountKey, parentTenderId, result.data);
      lifecycle.applyAnnotationWrite(accountKey, parentTenderId, result.data, revisionOf(result.data));
    } else if (action === 'annotation.update' && annotationId) {
      const tenderId = parentTenderId ?? lifecycle.findAnnotation(accountKey, annotationId)?.tenderId;
      if (tenderId) {
        lifecycle.applyWriteResponse(accountKey, tenderId, result.data);
        lifecycle.applyAnnotationWrite(accountKey, tenderId, result.data, revisionOf(result.data));
      }
    } else if (action === 'annotation.delete' && annotationId) {
      if (parentTenderId) lifecycle.applyWriteResponse(accountKey, parentTenderId, result.data);
      lifecycle.removeAnnotation(accountKey, annotationId, revisionOf(result.data));
    } else if (action === 'annotation.import') {
      const parsed: AnnotationImportResult = normalizeAnnotationImportResult(result.data);
      lifecycle.applyAnnotationImport(accountKey, requestItems, parsed, lifecycleFieldsOf(result.data));
    }
  }
  let deletedByRefresh = false;
  let normalized: ReturnType<typeof normalizeConflictCurrent> | undefined;
  if (!result.ok && lifecycle && accountKey && CONFLICT_CODES.has(result.error.code)) {
    const currentRaw = (result.error as { current?: unknown }).current;
    normalized = normalizeConflictCurrent(currentRaw) ?? undefined;
    const tenderId = parentTenderId ?? normalized?.id;
    let deletedByConflict = false;
    if (result.error.code === 'TENDER_DELETED') {
      // Shared delete helper: tombstone + row/annotation/state cleanup + bytes-first attachment cleanup + event with deleted/current.
      if (tenderId) await lifecycle.markTenderDeleted(accountKey, tenderId, 'deleted', normalized?.revision, result.error.code, normalized);
      deletedByConflict = true;
    } else if (normalized) {
      const applied = await lifecycle.applyConflictCurrent(accountKey, normalized, result.error.code);
      deletedByConflict = applied?.deleted === true;
    }
    if (tenderId && REFRESH_CODES.has(result.error.code) && !deletedByConflict) {
      // At most one automatic detail refresh, never with If-None-Match; a 404 becomes a tombstone.
      try {
        const refreshed = await transport({ method: 'GET', path: `/v1/tenders/${encodeURIComponent(tenderId)}` });
        if (refreshed.ok) {
          lifecycle.upsertTenderFromDetail(accountKey, refreshed.data);
        } else if (refreshed.error.status === 404 || refreshed.error.code === 'NOT_FOUND' || refreshed.error.code === 'TENDER_DELETED') {
          await lifecycle.markTenderDeleted(accountKey, tenderId, 'deleted', undefined, refreshed.error.code);
          deletedByRefresh = true;
        }
      } catch { /* best effort */ }
    }
  }
  if (deletedByRefresh && !result.ok) {
    // B18: 404 detail refresh tombstone overrides the original conflict so renderer shows TENDER_DELETED offline state.
    const deletedCurrent = normalized
      ? { ...normalized, deletedAt: normalized.deletedAt ?? new Date().toISOString() }
      : undefined;
    return {
      ...result,
      error: {
        ...result.error,
        code: 'TENDER_DELETED',
        message: '商机已删除',
        ...(deletedCurrent ? { current: deletedCurrent } : {}),
      },
    };
  }
  return result;
}
