import { contractSessionTitle } from '../../../shared/contract-review/title.js';

export interface ContractTitleBackfillRow {
  id: string;
  title?: string;
  profileId?: string;
  piFile?: string | null;
}

export interface ContractReviewRef {
  userKey: string;
  reviewId: string;
}

export interface ContractTitleBackfillDeps {
  rows: ContractTitleBackfillRow[];
  /** Resolve the review meta owner for an untitled contract-review session. */
  resolveReview: (row: ContractTitleBackfillRow) => Promise<ContractReviewRef | null> | ContractReviewRef | null;
  /** Read review meta.json document.fileName for a review (must verify meta.sessionId === row.id). */
  readDocumentFileName: (userKey: string, reviewId: string, sessionId: string) => Promise<string | null> | string | null;
  /** User rename lock (titleLockedByUser) — never overwrite when true. */
  isLockedByUser: (sessionId: string) => boolean;
  /** Append the Pi session_info entry to the session JSONL; false means an existing title blocked it. */
  appendSessionTitle: (piFile: string, title: string) => Promise<boolean | void> | boolean | void;
  titleFor?: (fileName: string) => string;
}

/**
 * Historical backfill for contract-review sessions that have no Pi session_info yet:
 * fill the title from review meta.json document.fileName. Never overwrites a real
 * title, a user-locked rename, or an existing different Pi session name; skips other agents.
 */
export async function backfillContractReviewSessionTitles(deps: ContractTitleBackfillDeps): Promise<number> {
  const titleFor = deps.titleFor ?? contractSessionTitle;
  let updated = 0;
  for (const row of deps.rows) {
    if (row.profileId !== 'contract-review') continue;
    if (typeof row.title === 'string' && row.title.trim()) continue;
    if (!row.piFile) continue;
    if (deps.isLockedByUser(row.id)) continue;
    let review: ContractReviewRef | null = null;
    try {
      review = await deps.resolveReview(row);
    } catch {
      review = null;
    }
    if (!review) continue;
    let fileName: string | null = null;
    try {
      fileName = await deps.readDocumentFileName(review.userKey, review.reviewId, row.id);
    } catch {
      fileName = null;
    }
    if (!fileName || !fileName.trim()) continue;
    // 同一同步 tick 内再查一次：await 期间用户可能刚改名并置位 titleLockedByUser。
    if (deps.isLockedByUser(row.id)) continue;
    if (typeof row.title === 'string' && row.title.trim()) continue;
    const title = titleFor(fileName);
    try {
      const written = await deps.appendSessionTitle(row.piFile, title);
      if (written === false) continue;
      row.title = title;
      updated += 1;
    } catch { /* missing/unreadable session file: leave row untitled */ }
  }
  return updated;
}
