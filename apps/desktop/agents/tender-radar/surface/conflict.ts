import type { AccountMatch, OpportunityWriteResult, Stage, Tender, TenderClaim, TenderConflictCurrent, TenderWriteLifecycle } from '@sparkii/connectors';

const STAGE_VALUES = new Set(['lead', 'following', 'bidding', 'submitted', 'won', 'lost']);
const isStage = (value: unknown): value is Stage => typeof value === 'string' && STAGE_VALUES.has(value);
import { STATUS_FILTER_LABELS, UNCLAIMED_ARCHIVED_RESULT_HINT, formatWhen, isOpaqueUserId, type Opportunity } from './model.js';

export type ConflictAction =
  | 'claim' | 'release' | 'status' | 'feedback' | 'export' | 'cancel-analysis' | 'generate' | 'share'
  | 'annotation.create' | 'annotation.update' | 'annotation.delete' | 'annotation.import'
  | 'other';

export interface ConflictCardState {
  code: string;
  current?: TenderConflictCurrent;
  tenderId?: string;
  action?: ConflictAction;
  status?: string;
  message?: string;
  requestId?: string;
  deleted?: boolean;
}

export interface ConflictCardCopy {
  title: string;
  detail?: string;
  body: string;
  tone: 'error' | 'info';
  primaryLabel?: string;
  closeLabel: string;
  showRefresh: boolean;
}

const ACTION_LABEL: Record<ConflictAction, string> = {
  claim: '认领',
  release: '取消认领',
  status: '更新状态',
  feedback: '提交反馈',
  export: '导出',
  'cancel-analysis': '取消详评',
  generate: '生成团队详评',
  share: '共享商机',
  'annotation.create': '发布团队批注',
  'annotation.update': '编辑团队批注',
  'annotation.delete': '删除团队批注',
  'annotation.import': '导入本机批注到团队',
  other: '本次操作',
};

const STATUS_LABEL: Record<string, string> = {
  ...STATUS_FILTER_LABELS,
  closed: '已关闭',
};

function knownOwnerName(item: Pick<Tender, 'claim' | 'followUp'> | undefined, current: TenderConflictCurrent): string | undefined {
  const claimedBy = current.claimedBy?.trim();
  if (!claimedBy) return undefined;
  const ownerName = item?.followUp?.ownerName?.trim();
  const followOwnerId = item?.followUp?.ownerUserId?.trim();
  if (ownerName && !isOpaqueUserId(ownerName) && (followOwnerId === undefined || followOwnerId === claimedBy)) return ownerName;
  const claimName = item?.claim?.userName?.trim();
  const claimId = item?.claim?.userId?.trim();
  if (claimName && !isOpaqueUserId(claimName) && (claimId === undefined || claimId === claimedBy)) return claimName;
  return undefined;
}

/**
 * 冲突摘要里的认领显示名（design §5.3 / §10.2 #39）：绝不把 userId 当显示名，
 * 缺显示名时固定「已认领（其他成员）」，空则「未认领」。
 */
export function conflictOwnerLabel(item: Pick<Tender, 'claim' | 'followUp'> | undefined, current: TenderConflictCurrent): string {
  const claimedBy = typeof current.claimedBy === 'string' ? current.claimedBy.trim() : '';
  if (!claimedBy) return '未认领';
  return knownOwnerName(item, current) ?? '已认领（其他成员）';
}

export function conflictSummaryLine(current: TenderConflictCurrent, item?: Pick<Tender, 'claim' | 'followUp'>): string {
  const status = STATUS_LABEL[current.followUpStatus] ?? current.followUpStatus;
  return `最新版本 r${current.revision} · 状态 ${status} · 认领：${conflictOwnerLabel(item, current)} · 更新于 ${formatWhen(current.updatedAt)}`;
}

export function conflictCardCopy(state: ConflictCardState, item?: Opportunity): ConflictCardCopy {
  const current = state.current;
  const actionName = ACTION_LABEL[state.action ?? 'other'] ?? ACTION_LABEL.other;
  const summary = current ? conflictSummaryLine(current, item && !('kind' in item && item.kind === 'private') ? item as Tender : undefined) : undefined;
  switch (state.code) {
    case 'REVISION_CONFLICT':
      return {
        title: '这条商机已被其他人更新',
        ...(summary ? { detail: summary } : {}),
        body: '你的操作没有提交，输入和草稿已保留。',
        tone: 'error',
        primaryLabel: '刷新最新',
        closeLabel: '取消',
        showRefresh: true,
      };
    case 'TENDER_ARCHIVED':
      return {
        title: '这条商机已归档',
        body: `归档后仅支持结果回填、追加批注、提交反馈与导出；${actionName}没有提交。`,
        tone: 'error',
        closeLabel: '知道了',
        showRefresh: false,
      };
    case 'TENDER_DELETED':
      return {
        title: '内容已下线',
        body: '这条商机已从平台删除，无法继续操作。已导入的标书项目仍可在本机打开。',
        tone: 'error',
        closeLabel: '知道了',
        showRefresh: false,
      };
    case 'PRECONDITION_REQUIRED':
      return {
        title: '需要先刷新这条商机再操作',
        ...(summary ? { detail: summary } : {}),
        body: '这次操作没有提交。请刷新最新内容后重新确认。',
        tone: 'error',
        primaryLabel: '刷新最新',
        closeLabel: '取消',
        showRefresh: true,
      };
    case 'IDEMPOTENCY_CONFLICT':
      return {
        title: '请求标识冲突',
        body: '请求标识冲突，本次操作没有提交。请重新发起这次操作。',
        tone: 'error',
        closeLabel: '知道了',
        showRefresh: false,
      };
    case 'FORBIDDEN':
    case 'ACCESS_DISABLED': {
      const archivedResult = state.message === '只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。';
      return {
        title: '没有权限执行这次操作',
        body: archivedResult
          ? '只有认领人或管理员（可代管理）可以回填这条商机的中标/未中标结果。'
          : state.message || '当前账号没有操作团队商机的权限，请联系管理员或切换账号。',
        tone: 'error',
        closeLabel: '关闭',
        showRefresh: false,
      };
    }
    case 'VALIDATION_ERROR':
      return {
        title: '提交的内容不符合要求',
        body: state.message || '提交的内容不符合要求，请修改后重试。',
        tone: 'error',
        closeLabel: '关闭',
        showRefresh: false,
      };
    default:
      return {
        title: '这次操作没有提交',
        ...(summary ? { detail: summary } : {}),
        body: state.message || '请刷新最新内容后重新确认。',
        tone: 'error',
        ...(current ? { primaryLabel: '刷新最新' } : {}),
        closeLabel: '关闭',
        showRefresh: Boolean(current),
      };
  }
}

/** Merge contract `error.current` fact fields into a local list/detail Tender (no drafts/notes touched). */
export function mergeConflictCurrentIntoTender(item: Tender, current: TenderConflictCurrent): Tender {
  const claimedBy = typeof current.claimedBy === 'string' ? current.claimedBy.trim() : '';
  const previousFollow = item.followUp;
  const sameOwner = claimedBy && previousFollow?.ownerUserId === claimedBy;
  const followUp = {
    ...(previousFollow ?? {}),
    status: current.followUpStatus,
    updatedAt: current.updatedAt,
    ...(claimedBy ? { ownerUserId: claimedBy } : {}),
    ...(claimedBy
      ? (sameOwner && previousFollow?.ownerName ? { ownerName: previousFollow.ownerName } : {})
      : {}),
  } as NonNullable<Tender['followUp']>;
  if (!claimedBy) {
    delete (followUp as Partial<typeof followUp>).ownerUserId;
    delete (followUp as Partial<typeof followUp>).ownerName;
  } else if (!sameOwner) {
    delete (followUp as Partial<typeof followUp>).ownerName;
  }
  const merged: Tender = {
    ...item,
    id: current.id || item.id,
    title: current.title || item.title,
    revision: current.revision,
    contentVersion: current.contentVersion,
    attachmentsVersion: current.attachmentsVersion,
    archiveState: current.archiveState,
    archivedAt: current.archivedAt,
    archiveReason: current.archiveReason,
    updatedAt: current.updatedAt,
    followUp,
  };
  if (current.deadline !== null && current.deadline !== undefined) merged.deadline = current.deadline;
  else delete merged.deadline;
  if (claimedBy) {
    const previousClaim = item.claim;
    merged.claim = previousClaim?.userId === claimedBy
      ? { ...previousClaim, userId: claimedBy, userName: previousClaim.userName ?? '', claimedAt: previousClaim.claimedAt ?? current.updatedAt }
      : { userId: claimedBy, userName: '', claimedAt: current.updatedAt };
    if (previousClaim?.userId === claimedBy && previousClaim.userName && isOpaqueUserId(previousClaim.userName)) {
      merged.claim = { ...merged.claim, userName: '' };
    }
  } else {
    delete merged.claim;
  }
  return merged;
}

/**
 * Claim success write-back: active claim is the source of truth for the current owner.
 * Sync the legacy followUp owner display fields from the claim response so a stale
 * historical ownerName (old /status residue) can never shadow the new claimer.
 */
export function applyClaimOwner(item: Tender, claim: TenderClaim): Tender {
  const next: Tender = { ...item, claim };
  if (next.followUp) {
    const followUp = { ...next.followUp };
    const userId = typeof claim.userId === 'string' ? claim.userId.trim() : '';
    const userName = typeof claim.userName === 'string' ? claim.userName.trim() : '';
    if (userId) followUp.ownerUserId = userId; else delete followUp.ownerUserId;
    if (userName) followUp.ownerName = userName; else delete followUp.ownerName;
    next.followUp = followUp;
  }
  return next;
}

/**
 * Release (DELETE /tenders/:id/claim) success removes the local owner facts immediately:
 * claim is deleted and followUp.ownerName/ownerUserId are cleared; other followUp facts stay.
 * Kept separate from applyWriteLifecycle so missing additive fields elsewhere remain non-overwriting.
 */
export function clearReleasedOwner(item: Tender): Tender {
  const next: Tender = { ...item };
  delete next.claim;
  if (next.followUp) {
    const followUp = { ...next.followUp };
    delete followUp.ownerUserId;
    delete followUp.ownerName;
    next.followUp = followUp;
  }
  return next;
}

/** Apply the 6-field write lifecycle echo + P2 additive fields onto a local Tender (absent -> no change). */
export function applyWriteLifecycle<T extends TenderWriteLifecycle>(item: Tender, response: T): Tender {
  const next: Tender = { ...item };
  const additive = response as unknown as Record<string, unknown>;
  if (typeof response.revision === 'number' && Number.isSafeInteger(response.revision) && response.revision >= 0) next.revision = response.revision;
  if (typeof response.contentVersion === 'number' && Number.isSafeInteger(response.contentVersion)) next.contentVersion = response.contentVersion;
  if (typeof response.attachmentsVersion === 'number' && Number.isSafeInteger(response.attachmentsVersion)) next.attachmentsVersion = response.attachmentsVersion;
  if (response.archiveState === 'active' || response.archiveState === 'archived') next.archiveState = response.archiveState;
  if (response.archivedAt === null || typeof response.archivedAt === 'string') next.archivedAt = response.archivedAt;
  if (response.archiveReason === null || response.archiveReason === 'deadline_passed' || response.archiveReason === 'manual') next.archiveReason = response.archiveReason;
  // P2 additive top-level merge (N3/B12): present-only, missing keys never fabricated; archiveReason stays P1 two-value.
  if (typeof additive.opportunityId === 'string' && additive.opportunityId) next.opportunityId = additive.opportunityId;
  if (isStage(additive.stage)) next.stage = additive.stage;
  if (typeof additive.paused === 'boolean') next.paused = additive.paused;
  if (Array.isArray(additive.allowedNextStages)) next.allowedNextStages = additive.allowedNextStages.filter(isStage);
  if (Array.isArray(additive.adminRollbackStages)) next.adminRollbackStages = additive.adminRollbackStages.filter(isStage);
  if (additive.accountId === null || typeof additive.accountId === 'string') next.accountId = additive.accountId;
  if (additive.accountMatch === null || additive.accountMatch === 'exact_credit' || additive.accountMatch === 'exact_name' || additive.accountMatch === 'created') {
    next.accountMatch = additive.accountMatch as AccountMatch | null;
  }
  if (typeof additive.creditCodeMissing === 'boolean') next.creditCodeMissing = additive.creditCodeMissing;
  return next;
}

/**
 * D1: merge a P2 opportunity write result onto a cached P1 announcement row so the same-session
 * 「打开关联公告」 never shows the stale writable state (archive/stage/claim/release/result).
 */
export function applyOpportunityWriteToTender(item: Tender, result: OpportunityWriteResult): Tender {
  // Multi-tender rows keep their own id/title; only the primary tender echoes result.title.
  const next: Tender = {
    ...item,
    id: item.id,
    title: item.id === result.tenderId && result.title ? result.title : item.title,
    revision: result.revision,
    contentVersion: result.contentVersion,
    attachmentsVersion: result.attachmentsVersion,
    archiveState: result.archiveState,
    archivedAt: result.archivedAt,
    archiveReason: result.archiveReason === 'deadline_passed' ? 'deadline_passed' : result.archiveReason ? 'manual' : null,
    updatedAt: result.updatedAt || item.updatedAt,
    opportunityId: result.opportunityId || item.opportunityId,
    stage: result.stage,
    paused: result.paused === true,
    allowedNextStages: result.allowedNextStages,
    adminRollbackStages: result.adminRollbackStages,
    accountId: result.accountId,
    accountMatch: result.accountMatch,
    creditCodeMissing: result.creditCodeMissing === true,
  };
  const previousFollow = item.followUp;
  const followUp = {
    ...(previousFollow ?? {}),
    status: result.status,
    updatedAt: result.updatedAt || previousFollow?.updatedAt || item.updatedAt,
    ...(result.ownerId ? { ownerUserId: result.ownerId } : {}),
  } as NonNullable<Tender['followUp']>;
  if (result.ownerId) {
    if (result.ownerName) followUp.ownerName = result.ownerName;
    else if (previousFollow?.ownerUserId !== result.ownerId) delete followUp.ownerName;
  }
  if (!result.ownerId) {
    delete (followUp as Partial<typeof followUp>).ownerUserId;
    delete (followUp as Partial<typeof followUp>).ownerName;
  }
  next.followUp = followUp;
  if (result.ownerId) {
    next.claim = {
      userId: result.ownerId,
      userName: result.ownerName ?? (item.claim?.userId === result.ownerId ? item.claim.userName : ''),
      claimedAt: item.claim && item.claim.userId === result.ownerId ? item.claim.claimedAt : (result.updatedAt || item.updatedAt),
    };
  } else {
    delete next.claim;
  }
  return next;
}

export function isArchivedTeam(item: Opportunity): boolean {
  return !('kind' in item && item.kind === 'private') && (item as Tender).archiveState === 'archived';
}

export const ARCHIVED_RESULT_DENIED_COPY = UNCLAIMED_ARCHIVED_RESULT_HINT;

/**
 * N6: unified with main-process TENDER_LEVEL_WRITE_ACTIONS — only NOT_FOUND on tender-level writes
 * means the tender was deleted; analysis child-resource 404/TARGET_UNKNOWN stay action-level errors.
 */
export function isTenderLevelNotFound(code: string, action: ConflictAction): boolean {
  return code === 'NOT_FOUND'
    && (action === 'claim' || action === 'release' || action === 'status' || action === 'generate');
}
