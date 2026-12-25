import { normalizeOpportunityConflictCurrent } from '@sparkii/connectors';
import type { Runtime } from './runtime.js';
import type { ConnectorRequestResult } from '../preload/api-types.js';

export type OpportunityDetailRefresh = (tenderId: string) => Promise<{ ok: boolean; status?: number; data?: unknown }>;

const OPPORTUNITY_CONFLICT_REFRESH_CODES = new Set(['REVISION_CONFLICT', 'TENDER_ARCHIVED', 'PRECONDITION_REQUIRED']);

const SAFE_TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/**
 * The single P2 write action set (N8). `finalizeOpportunityWrite` and `stripIfMatch`
 * share this exact constant; CRM validation/backfill lands in PR-2.
 */
export const P2_WRITE_ACTIONS: ReadonlySet<string> = new Set([
  'opportunity.stage',
  'opportunity.archive',
  'account.contact.create',
  'contact.update',
]);

/** Extract and validate the opportunity id from `/v1/opportunities/:id/(stage|archive)`. */
export function extractOpportunityId(path: string): string | undefined {
  const match = /^\/v1\/opportunities\/([^/]+)\/(?:stage|archive)$/.exec(path);
  if (!match) return undefined;
  let decoded: string;
  try { decoded = decodeURIComponent(match[1]!); } catch { return undefined; }
  return SAFE_TARGET_ID.test(decoded) && !/^[A-Za-z]:/.test(decoded) ? decoded : undefined;
}

/**
 * PR-1 freezes this async entry point (B4/N10): tenderRadarRendererAction awaits it after
 * transport and before returning. PR-2 fills in cache merge / conflict / delete behavior.
 */
export async function finalizeOpportunityWrite(
  rt: Runtime | undefined,
  accountKey: string | undefined,
  opportunityId: string,
  action: string,
  result: ConnectorRequestResult,
  refreshDetail?: OpportunityDetailRefresh,
): Promise<void> {
  if (!P2_WRITE_ACTIONS.has(action)) return;
  // Account/contact writes never touch tender/opportunity cache (contract §4.3/D17).
  if (action === 'account.contact.create' || action === 'contact.update') return;
  if (!extractOpportunityId(`/v1/opportunities/${encodeURIComponent(opportunityId)}/stage`)) return;
  const lifecycle = rt?.radarLifecycle;
  if (!rt || !lifecycle || !accountKey) return;
  const tenderIdForOpportunity = (): string | undefined => (
    typeof (lifecycle as { tenderIdForOpportunity?: unknown }).tenderIdForOpportunity === 'function'
      ? lifecycle.tenderIdForOpportunity(accountKey, opportunityId)
      : undefined
  );
  const errorRecord = result.ok ? undefined : (typeof result.error === 'object' && result.error !== null
    ? result.error as { code?: string; current?: unknown; opportunityCurrent?: unknown }
    : undefined);
  if (result.ok) {
    const data = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
      ? result.data as Record<string, unknown> : undefined;
    if (!data) return;
    const rawTenderId = data.tenderId ?? data.primaryTenderId;
    if (typeof rawTenderId !== 'string' || !rawTenderId.trim()) return;
    lifecycle.applyOpportunityWriteResponse(accountKey, rawTenderId.trim(), opportunityId, data, action);
    return;
  }
  if (!errorRecord) return;
  const code = typeof errorRecord.code === 'string' ? errorRecord.code : '';
  const currentCandidate = errorRecord.opportunityCurrent ?? errorRecord.current;
  const current = normalizeOpportunityConflictCurrent(currentCandidate);
  if (code === 'TENDER_DELETED') {
    const tenderId = current?.tenderId || tenderIdForOpportunity();
    if (!tenderId) return;
    await lifecycle.markTenderDeleted(accountKey, tenderId, 'deleted', current?.revision, 'TENDER_DELETED');
    return;
  }
  if (code === 'REVISION_CONFLICT' || code === 'TENDER_ARCHIVED' || code === 'STAGE_TRANSITION_INVALID'
    || code === 'PRECONDITION_REQUIRED') {
    if (current) lifecycle.applyOpportunityConflictCurrent(accountKey, current, code);
    if (OPPORTUNITY_CONFLICT_REFRESH_CODES.has(code) && refreshDetail) {
      const tenderId = current?.tenderId || tenderIdForOpportunity();
      if (!tenderId) return;
      try {
        const refreshed = await refreshDetail(tenderId);
        if (refreshed.ok && (refreshed.status === undefined || refreshed.status < 400) && refreshed.data !== undefined) {
          lifecycle.upsertTenderFromDetail(accountKey, refreshed.data);
        }
      } catch { /* refresh failure never deletes or tombstones the row */ }
    }
  }
  // PAUSED_REQUIRES_FOLLOWING / IDEMPOTENCY_CONFLICT / FORBIDDEN / NOT_FOUND: result passes through, cache untouched.
}
