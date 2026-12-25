/**
 * 确定性发现生成（B16/B9）：severity/tier 锁规则值；proposedText 取建议槽；
 * fallbackTexts 取其余槽位（must_hold→priority→concede 顺序、按文本去重）。
 */
import type { Anchor, FallbackTier, NegotiationTier, ReviewItem, RevisionSlot } from '../domain.js';
import type { EffectiveRule } from '../rules/schema.js';

export const SLOT_FOR_TIER: Record<NegotiationTier, RevisionSlot> = {
  must_hold: 'a',
  priority: 'b',
  concede: 'c',
  legal_confirm: 'a',
};

export const FALLBACK_TIER_ORDER: Array<{ tier: FallbackTier; slot: RevisionSlot }> = [
  { tier: 'must_hold', slot: 'a' },
  { tier: 'priority', slot: 'b' },
  { tier: 'concede', slot: 'c' },
];

export function revisionTextForTier(
  revisions: EffectiveRule['revisions'],
  tier: NegotiationTier,
): string {
  const slot = SLOT_FOR_TIER[tier];
  return revisions[slot] ?? '';
}

export function fallbackTextsForTier(
  revisions: EffectiveRule['revisions'],
  tier: NegotiationTier,
): Array<{ tier: FallbackTier; text: string }> {
  const recommendedSlot = SLOT_FOR_TIER[tier];
  const out: Array<{ tier: FallbackTier; text: string }> = [];
  const seen = new Set<string>();
  const recommendedText = (revisions[recommendedSlot] ?? '').trim();
  if (recommendedText) seen.add(recommendedText);
  for (const entry of FALLBACK_TIER_ORDER) {
    if (entry.slot === recommendedSlot) continue;
    const text = revisions[entry.slot] ?? '';
    const trimmed = text.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push({ tier: entry.tier, text });
  }
  return out;
}

export interface DeterministicItemInput {
  rule: EffectiveRule;
  checkPointId: string;
  quote: string;
  anchor: Anchor;
  rationale: string;
  details?: Record<string, unknown>;
  /** 同一 checkpoint 多条 finding 时附加稳定序号（仅第二条及以后） */
  reviewPointIdSuffix?: string;
}

export function buildDeterministicReviewItem(input: DeterministicItemInput): ReviewItem {
  const { rule, checkPointId, quote, anchor, rationale, details } = input;
  const slot = SLOT_FOR_TIER[rule.defaultTier];
  const proposedText = rule.revisions[slot] ?? '';
  const fallbackTexts = fallbackTextsForTier(rule.revisions, rule.defaultTier);
  const unlocated = quote.trim().length === 0 && anchor.verified === false;
  const anchorDegraded = anchor.verified === false || anchor.ambiguous === true || anchor.confidence === 'fuzzy';
  const needsConfirm = unlocated || rule.severity === 'low' || anchorDegraded;
  const legalConfirmDefault = rule.defaultTier === 'legal_confirm';
  const reviewPointId = `rule:${rule.id}#${checkPointId}${input.reviewPointIdSuffix ? `#${input.reviewPointIdSuffix}` : ''}`;
  return {
    reviewPointId,
    ruleId: rule.id,
    checkPointId,
    category: rule.category,
    severity: rule.severity,
    negotiationTier: rule.defaultTier,
    anchor,
    quote,
    ...(unlocated ? { unlocated: true } : {}),
    ...(details !== undefined ? { details } : {}),
    rationale,
    legalBasisStatus: 'not_found',
    legalBasisRefs: [],
    proposedText,
    fallbackTexts,
    confidence: 0.95,
    needsConfirm,
    legalConfirmDefault,
    escalation: {
      required: needsConfirm,
      ...(needsConfirm
        ? {
            reason: unlocated
              ? '原文未定位（无可用签署区/正文上下文），需人工核对合同原文'
              : rule.severity === 'low'
                ? '规则严重度为「需确认」'
                : '原文锚点需人工确认',
          }
        : {}),
    },
    evidence: [
      { kind: 'rule', ruleId: rule.id, checkPointId, title: rule.title },
      { kind: 'contract', quote, anchor },
    ],
    source: 'deterministic',
  };
}
