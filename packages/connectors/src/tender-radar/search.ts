import type {
  TenderArchiveState,
  TenderFollowUpStatus,
  TenderListQuery,
} from './types.js';

/**
 * Server-side tender search mapping (desktop design §9.3 A / contract v1.1 table 3.1-A).
 *
 * The cursor family is chosen by the query shape, never parsed from the opaque cursor:
 *  - legacy/old parameters (including only `q` and an explicit `archiveState=active`) → offset `o:N`;
 *  - `archiveState=archived|all` or any `buyer` / `deadlineFrom` / `deadlineTo` → keyset cursor.
 * A cursor from one family must never be sent with a query from the other family.
 */
export type TenderSearchCursorKind = 'offset' | 'keyset';

export interface TenderSearchParams {
  q?: string;
  category?: string;
  region?: string;
  status?: string;
  hasDetail?: boolean;
  buyer?: string;
  deadlineFrom?: string;
  deadlineTo?: string;
  /** Only sent when explicitly provided (default/omitted keeps the legacy old-params shape). */
  archiveState?: TenderArchiveState | 'all';
  scope?: 'all' | 'team' | 'private';
  limit?: number;
  cursor?: string | null;
  /** Cursor family that produced `cursor`; required whenever `cursor` is present (no mixing). */
  cursorKind?: TenderSearchCursorKind;
  /** Legacy server (missing /v1/me capabilities) or capability unknown: old query keys only. */
  legacy?: boolean;
  /** Per-bit lifecycle gate: when false, omit `archiveState` but keep buyer/deadline old-extension params. */
  sendLifecycleState?: boolean;
  /** Advanced search fields (buyer / deadlineFrom / deadlineTo). */
  advancedFilters?: boolean;
}

const TEAM_STATUSES: ReadonlySet<string> = new Set(['new', 'following', 'won', 'lost', 'paused']);

const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export function tenderSearchCursorKind(
  params: Pick<TenderSearchParams, 'archiveState' | 'buyer' | 'deadlineFrom' | 'deadlineTo' | 'legacy'>,
): TenderSearchCursorKind {
  if (params.legacy === true) return 'offset';
  if (params.archiveState === 'archived' || params.archiveState === 'all') return 'keyset';
  if (trimmed(params.buyer) || trimmed(params.deadlineFrom) || trimmed(params.deadlineTo)) return 'keyset';
  return 'offset';
}

/** Whether any server-side search parameter is active (local cache view otherwise). */
export function hasTenderServerSearchCriteria(params: TenderSearchParams): boolean {
  if (trimmed(params.q) || trimmed(params.buyer) || trimmed(params.deadlineFrom) || trimmed(params.deadlineTo)) return true;
  if (params.category && params.category !== 'all') return true;
  if (params.region && params.region !== 'all') return true;
  if (params.hasDetail === true) return true;
  if (params.status && TEAM_STATUSES.has(params.status)) return true;
  return false;
}

/**
 * Build the exact `GET /v1/tenders` query for server search.
 * - `q` is title contains only; dates stay `YYYY-MM-DD` strings (server interprets them half-open `[from,to)`);
 * - `scope` is omitted for 全部/团队 and sent as `scope=mine` for 我的 (server semantics = claimed by me);
 * - desktop-only `band`/`urgent` are never sent;
 * - no syncToken is sent (search never touches delta cache state).
 */
export function buildTenderSearchQuery(params: TenderSearchParams): TenderListQuery {
  const legacy = params.legacy === true;
  const advanced = !legacy && params.advancedFilters !== false;
  const sendLifecycle = !legacy && params.sendLifecycleState !== false;
  const query: TenderListQuery = {
    limit: typeof params.limit === 'number' && Number.isFinite(params.limit) ? params.limit : 50,
  };
  // Only an explicit archiveState is sent (q-only stays old-params; explicit active is offset).
  if (sendLifecycle && params.archiveState !== undefined) query.archiveState = params.archiveState;
  const q = trimmed(params.q);
  if (q) query.q = q;
  if (params.category && params.category !== 'all') query.category = params.category;
  if (params.region && params.region !== 'all') query.region = params.region;
  if (params.status && TEAM_STATUSES.has(params.status)) query.status = params.status as TenderFollowUpStatus;
  if (params.hasDetail === true) query.hasDetail = true;
  const buyer = trimmed(params.buyer);
  if (advanced && buyer) query.buyer = buyer;
  const deadlineFrom = trimmed(params.deadlineFrom);
  if (advanced && deadlineFrom) query.deadlineFrom = deadlineFrom;
  const deadlineTo = trimmed(params.deadlineTo);
  if (advanced && deadlineTo) query.deadlineTo = deadlineTo;
  if (params.scope === 'private') query.scope = 'mine';
  const cursor = typeof params.cursor === 'string' ? params.cursor.trim() : '';
  if (cursor) {
    const kind = tenderSearchCursorKind({
      legacy,
      ...(params.archiveState !== undefined ? { archiveState: params.archiveState } : {}),
      ...(params.buyer !== undefined ? { buyer: params.buyer } : {}),
      ...(params.deadlineFrom !== undefined ? { deadlineFrom: params.deadlineFrom } : {}),
      ...(params.deadlineTo !== undefined ? { deadlineTo: params.deadlineTo } : {}),
    });
    // Never forward a cursor unless the caller declares which family produced it (no mixing).
    if (params.cursorKind === kind) query.cursor = cursor;
  }
  return query;
}
