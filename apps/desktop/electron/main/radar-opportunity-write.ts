import type { Runtime } from './runtime.js';
import type { ConnectorRequestResult } from '../preload/api-types.js';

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
  _rt: Runtime | undefined,
  _accountKey: string | undefined,
  _opportunityId: string,
  _action: string,
  _result: ConnectorRequestResult,
): Promise<void> {
  // Intentionally empty in PR-1; the shared signature/semantics are frozen here.
}
