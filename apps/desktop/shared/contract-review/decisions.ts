/**
 * 用户复核决策模型（B9/B16；spec §4.6）。
 *
 * - needsConfirm（low/anchor 降级）≠ needsLegal；decisions.needsLegal 默认仅 =
 *   item.legalConfirmDefault（default_tier==='legal_confirm'），用户可手动标记/撤销；
 * - 用户编辑只写 decisions.finalText，不改 result.json；
 * - use_fallback 固定取 concede 槽（不存在/与建议改法相同则拒绝）；
 * - 幂等：相同内容不更新时间戳/digest，便于 IPC 不重复追加事件；
 * - summary 按 items + decisions 重算（needsLegal 只数 decisions.needsLegal）。
 */
import type {
  FallbackTier,
  NegotiationTier,
  ReviewDecision,
  ReviewDecisionsFile,
  ReviewResultPackage,
} from './domain.js';
import { sha256Hex } from '../manuscript/hash.js';

export const DECISIONS_SCHEMA_VERSION = 1 as const;

export type DecisionActionType =
  | 'accept'
  | 'ignore'
  | 'use_fallback'
  | 'needs_legal'
  | 'edit_text'
  | 'reset';

export interface DecisionAction {
  reviewPointId: string;
  action: DecisionActionType;
  /** needs_legal 必填（显式 set，幂等，避免连点翻转） */
  needsLegal?: boolean;
  /** edit_text 必填 */
  finalText?: string;
  note?: string;
}

export class DecisionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'DecisionError';
    this.code = code;
  }
}

export interface ApplyDecisionResult {
  file: ReviewDecisionsFile;
  decision: ReviewDecision;
  changed: boolean;
}

export interface DecisionSummary {
  total: number;
  mustFix: number;
  negotiate: number;
  lowConfirm: number;
  needsLegal: number;
  byCategory: Record<string, number>;
  accepted: number;
  ignored: number;
  pending: number;
}

export function defaultDecisionForItem(
  item: ReviewResultPackage['items'][number],
  now: string,
): ReviewDecision {
  return {
    reviewPointId: item.reviewPointId,
    status: 'pending',
    chosenTier: item.negotiationTier,
    finalText: item.proposedText,
    edited: false,
    needsLegal: item.legalConfirmDefault === true,
    updatedAt: now,
  };
}

export function defaultDecisionsMap(
  items: readonly ReviewResultPackage['items'][number][],
  now: string,
): Record<string, ReviewDecision> {
  const decisions: Record<string, ReviewDecision> = {};
  for (const item of items) {
    decisions[item.reviewPointId] = defaultDecisionForItem(item, now);
  }
  return decisions;
}

/** 规范化 JSON（键排序）用于 digest 一致性。 */
export function canonicalizeDecisions(decisions: Record<string, ReviewDecision>): string {
  const reviewPointIds = Object.keys(decisions).sort();
  const ordered: Record<string, unknown> = {};
  for (const id of reviewPointIds) {
    const d = decisions[id]!;
    ordered[id] = {
      reviewPointId: d.reviewPointId,
      status: d.status,
      chosenTier: d.chosenTier,
      finalText: d.finalText,
      edited: d.edited,
      needsLegal: d.needsLegal,
      ...(d.note !== undefined ? { note: d.note } : {}),
      updatedAt: d.updatedAt,
    };
  }
  return JSON.stringify(ordered);
}

export function decisionsDigest(decisions: Record<string, ReviewDecision>): string {
  return sha256Hex(canonicalizeDecisions(decisions));
}

export function createDecisionsFile(input: {
  reviewId: string;
  items: readonly ReviewResultPackage['items'][number][];
  now?: string;
}): ReviewDecisionsFile {
  const now = input.now ?? new Date().toISOString();
  const decisions = defaultDecisionsMap(input.items, now);
  return {
    schemaVersion: DECISIONS_SCHEMA_VERSION,
    reviewId: input.reviewId,
    decisions,
    updatedAt: now,
    digest: decisionsDigest(decisions),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 校验并归一化 decisions.json；损坏返回 null 由调用方隔离。 */
export function validateDecisionsFile(
  raw: unknown,
): { valid: true; file: ReviewDecisionsFile } | { valid: false; reason: string } {
  if (!isRecord(raw)) return { valid: false, reason: 'decisions 必须是对象' };
  if (raw.schemaVersion !== DECISIONS_SCHEMA_VERSION) return { valid: false, reason: 'decisions schemaVersion 不支持' };
  if (typeof raw.reviewId !== 'string' || !raw.reviewId) return { valid: false, reason: 'decisions reviewId 缺失' };
  if (!isRecord(raw.decisions)) return { valid: false, reason: 'decisions.decisions 必须是对象' };
  if (typeof raw.updatedAt !== 'string') return { valid: false, reason: 'decisions updatedAt 缺失' };
  if (typeof raw.digest !== 'string') return { valid: false, reason: 'decisions digest 缺失' };
  const decisions: Record<string, ReviewDecision> = {};
  const statuses = new Set(['pending', 'accepted', 'ignored']);
  const tiers = new Set(['must_hold', 'priority', 'concede', 'legal_confirm']);
  for (const [id, value] of Object.entries(raw.decisions as Record<string, unknown>)) {
    if (!isRecord(value)) return { valid: false, reason: `decision ${id} 非法` };
    if (value.reviewPointId !== id) return { valid: false, reason: `decision ${id} reviewPointId 不一致` };
    if (typeof value.status !== 'string' || !statuses.has(value.status)) return { valid: false, reason: `decision ${id} status 非法` };
    if (typeof value.chosenTier !== 'string' || !tiers.has(value.chosenTier)) return { valid: false, reason: `decision ${id} chosenTier 非法` };
    if (typeof value.finalText !== 'string') return { valid: false, reason: `decision ${id} finalText 非法` };
    if (typeof value.edited !== 'boolean') return { valid: false, reason: `decision ${id} edited 非法` };
    if (typeof value.needsLegal !== 'boolean') return { valid: false, reason: `decision ${id} needsLegal 非法` };
    if (typeof value.updatedAt !== 'string') return { valid: false, reason: `decision ${id} updatedAt 非法` };
    if (value.note !== undefined && typeof value.note !== 'string') return { valid: false, reason: `decision ${id} note 非法` };
    decisions[id] = {
      reviewPointId: id,
      status: value.status as ReviewDecision['status'],
      chosenTier: value.chosenTier as NegotiationTier,
      finalText: value.finalText as string,
      edited: value.edited as boolean,
      needsLegal: value.needsLegal as boolean,
      ...(value.note !== undefined ? { note: value.note as string } : {}),
      updatedAt: value.updatedAt as string,
    };
  }
  const expectedDigest = decisionsDigest(decisions);
  if (raw.digest !== expectedDigest) return { valid: false, reason: 'decisions digest 不一致' };
  return {
    valid: true,
    file: {
      schemaVersion: DECISIONS_SCHEMA_VERSION,
      reviewId: raw.reviewId,
      decisions,
      updatedAt: raw.updatedAt,
      digest: raw.digest,
    },
  };
}

/** 补齐缺失项（result 新增 item/旧文件缺项）为默认值；不覆盖已有决策。 */
export function ensureDecisionsForItems(
  file: ReviewDecisionsFile,
  items: readonly ReviewResultPackage['items'][number][],
  now: string,
): { file: ReviewDecisionsFile; changed: boolean } {
  const next = { ...file.decisions };
  let changed = false;
  for (const item of items) {
    if (!next[item.reviewPointId]) {
      next[item.reviewPointId] = defaultDecisionForItem(item, now);
      changed = true;
    }
  }
  if (!changed) return { file, changed: false };
  return {
    file: {
      schemaVersion: DECISIONS_SCHEMA_VERSION,
      reviewId: file.reviewId,
      decisions: next,
      updatedAt: now,
      digest: decisionsDigest(next),
    },
    changed: true,
  };
}

export interface ConcedeFallbackCheck {
  ok: boolean;
  text?: string;
  reason?: string;
}

/** 「用让步版」固定取 concede 槽；不存在或与建议改法相同则不可用。 */
export function resolveConcedeFallback(
  item: ReviewResultPackage['items'][number],
): ConcedeFallbackCheck {
  const fallback = item.fallbackTexts.find((entry) => entry.tier === ('concede' as FallbackTier));
  const text = fallback?.text ?? '';
  if (!text.trim()) {
    return { ok: false, reason: '该项没有可用的让步版改法' };
  }
  if (text.trim() === (item.proposedText ?? '').trim()) {
    return { ok: false, reason: '让步版与建议改法相同，无需切换' };
  }
  return { ok: true, text };
}

function sameDecision(a: ReviewDecision, b: ReviewDecision): boolean {
  return a.reviewPointId === b.reviewPointId
    && a.status === b.status
    && a.chosenTier === b.chosenTier
    && a.finalText === b.finalText
    && a.edited === b.edited
    && a.needsLegal === b.needsLegal
    && (a.note ?? '') === (b.note ?? '');
}

export function applyDecisionAction(
  file: ReviewDecisionsFile,
  items: readonly ReviewResultPackage['items'][number][],
  action: DecisionAction,
  now: string = new Date().toISOString(),
): ApplyDecisionResult {
  const item = items.find((candidate) => candidate.reviewPointId === action.reviewPointId);
  if (!item) {
    throw new DecisionError('UNKNOWN_ITEM', '未找到对应的审查发现，无法保存复核决策');
  }
  const existing = file.decisions[item.reviewPointId] ?? defaultDecisionForItem(item, now);
  const next: ReviewDecision = { ...existing };

  switch (action.action) {
    case 'accept': {
      next.status = 'accepted';
      // 保留当前 chosenTier/finalText（未改过则用 item 默认；默认值已在 existing 中初始化）。
      if (!next.chosenTier) next.chosenTier = item.negotiationTier;
      if (!next.edited && !next.finalText) next.finalText = item.proposedText;
      break;
    }
    case 'use_fallback': {
      const fallback = resolveConcedeFallback(item);
      if (!fallback.ok || !fallback.text) {
        throw new DecisionError('NO_CONCEDE_FALLBACK', fallback.reason ?? '该项没有可用的让步版改法');
      }
      next.status = 'accepted';
      next.chosenTier = 'concede';
      next.finalText = fallback.text;
      next.edited = false;
      break;
    }
    case 'ignore': {
      next.status = 'ignored';
      break;
    }
    case 'needs_legal': {
      if (typeof action.needsLegal !== 'boolean') {
        throw new DecisionError('INVALID_NEEDS_LEGAL', '需法务确认标记必须明确指定为 true 或 false');
      }
      next.needsLegal = action.needsLegal;
      break;
    }
    case 'edit_text': {
      if (typeof action.finalText !== 'string') {
        throw new DecisionError('INVALID_FINAL_TEXT', '改法内容必须是文本');
      }
      if (next.status === 'accepted' && action.finalText.trim() === '') {
        throw new DecisionError('EMPTY_FINAL_TEXT', '采纳内容不能为空');
      }
      next.finalText = action.finalText;
      next.edited = true;
      break;
    }
    case 'reset': {
      const reset = defaultDecisionForItem(item, now);
      if (action.note !== undefined) {
        // reset 恢复默认，备注不保留（与 spec「恢复默认」一致）
      }
      if (sameDecision(existing, reset)) {
        return { file, decision: existing, changed: false };
      }
      return commitDecision(file, item.reviewPointId, reset, true, now);
    }
    default:
      throw new DecisionError('UNKNOWN_ACTION', '不支持的复核操作');
  }

  if (action.note !== undefined) {
    if (typeof action.note !== 'string') {
      throw new DecisionError('INVALID_NOTE', '备注必须是文本');
    }
    next.note = action.note;
  }
  if (sameDecision(existing, next)) {
    return { file, decision: existing, changed: false };
  }
  return commitDecision(file, item.reviewPointId, next, true, now);
}

function commitDecision(
  file: ReviewDecisionsFile,
  reviewPointId: string,
  decision: ReviewDecision,
  changed: boolean,
  now: string,
): ApplyDecisionResult {
  const stamped: ReviewDecision = { ...decision, updatedAt: now };
  const decisions = { ...file.decisions, [reviewPointId]: stamped };
  const nextFile: ReviewDecisionsFile = {
    schemaVersion: DECISIONS_SCHEMA_VERSION,
    reviewId: file.reviewId,
    decisions,
    updatedAt: now,
    digest: decisionsDigest(decisions),
  };
  return { file: nextFile, decision: stamped, changed };
}

/** 按 items + decisions 重算结论卡四计数（needsLegal 仅看 decisions.needsLegal）。 */
export function summarizeDecisions(
  items: readonly ReviewResultPackage['items'][number][],
  decisions: Record<string, ReviewDecision> | null | undefined,
): DecisionSummary {
  let mustFix = 0;
  let negotiate = 0;
  let lowConfirm = 0;
  let needsLegal = 0;
  let accepted = 0;
  let ignored = 0;
  let pending = 0;
  const byCategory: Record<string, number> = {};
  for (const item of items) {
    byCategory[item.category] = (byCategory[item.category] ?? 0) + 1;
    if (item.severity === 'high') mustFix++;
    else if (item.severity === 'medium') negotiate++;
    else lowConfirm++;
    const decision = decisions?.[item.reviewPointId];
    if (decision) {
      if (decision.needsLegal) needsLegal++;
      if (decision.status === 'accepted') accepted++;
      else if (decision.status === 'ignored') ignored++;
      else pending++;
    } else {
      if (item.legalConfirmDefault) needsLegal++;
      pending++;
    }
  }
  return {
    total: items.length,
    mustFix,
    negotiate,
    lowConfirm,
    needsLegal,
    byCategory,
    accepted,
    ignored,
    pending,
  };
}

/** 重算 ReviewResultPackage.summary 形状（与 summarizeDecisions 口径一致）。 */
export function recomputeResultSummary(
  result: ReviewResultPackage,
  decisions: Record<string, ReviewDecision> | null | undefined,
): ReviewResultPackage['summary'] {
  const summary = summarizeDecisions(result.items, decisions);
  return {
    total: summary.total,
    mustFix: summary.mustFix,
    negotiate: summary.negotiate,
    lowConfirm: summary.lowConfirm,
    needsLegal: summary.needsLegal,
    byCategory: summary.byCategory,
  };
}
