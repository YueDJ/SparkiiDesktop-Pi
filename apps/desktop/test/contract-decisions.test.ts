import { describe, expect, it } from 'vitest';
import {
  DecisionError,
  applyDecisionAction,
  createDecisionsFile,
  decisionsDigest,
  ensureDecisionsForItems,
  recomputeResultSummary,
  resolveConcedeFallback,
  summarizeDecisions,
  validateDecisionsFile,
} from '../shared/contract-review/decisions.js';
import { parseReviewPackage } from '../shared/contract-review/result/schema.js';
import type { ReviewItem, ReviewResultPackage } from '../shared/contract-review/domain.js';

const NOW = '2026-12-24T10:00:00.000Z';

function item(overrides: Partial<ReviewItem> & { reviewPointId: string }): ReviewItem {
  return {
    ruleId: 'pay-001',
    checkPointId: 'cp1',
    category: 'payment',
    severity: 'high',
    negotiationTier: 'must_hold',
    anchor: { charStart: 0, charEnd: 4, verified: true, confidence: 'exact' },
    quote: '第1条',
    rationale: '理由',
    legalBasisStatus: 'not_found',
    legalBasisRefs: [],
    proposedText: '建议改法',
    fallbackTexts: [
      { tier: 'priority', text: '重点争取改法' },
      { tier: 'concede', text: '让步改法' },
    ],
    confidence: 0.9,
    needsConfirm: false,
    legalConfirmDefault: false,
    escalation: { required: false },
    evidence: [
      { kind: 'rule', ruleId: 'pay-001', title: '规则' },
      { kind: 'contract', quote: '第1条', anchor: { charStart: 0, charEnd: 4 } },
    ],
    source: 'deterministic',
    ...overrides,
  };
}

const items: ReviewItem[] = [
  item({ reviewPointId: 'rule:pay-001#cp1' }),
  item({
    reviewPointId: 'rule:gen-001#cp1',
    ruleId: 'gen-001',
    category: 'general',
    severity: 'medium',
    negotiationTier: 'legal_confirm',
    legalConfirmDefault: true,
    proposedText: '需法务确认改法',
    fallbackTexts: [{ tier: 'concede', text: '需法务确认改法' }],
  }),
  item({
    reviewPointId: 'rule:party-003#cp7',
    ruleId: 'party-003',
    category: 'parties',
    severity: 'low',
    negotiationTier: 'priority',
    legalConfirmDefault: false,
    proposedText: '低风险建议改法',
    fallbackTexts: [{ tier: 'concede', text: '低风险让步版' }],
  }),
];

describe('decisions model (B9/B16)', () => {
  it('initializes needsLegal only from legalConfirmDefault; low+priority never defaults to legal', () => {
    const file = createDecisionsFile({ reviewId: 'rv_11111111-1111-4111-8111-111111111111', items, now: NOW });
    expect(file.decisions['rule:gen-001#cp1']!.needsLegal).toBe(true);
    expect(file.decisions['rule:party-003#cp7']!.needsLegal).toBe(false);
    expect(file.decisions['rule:pay-001#cp1']!.needsLegal).toBe(false);
    expect(file.decisions['rule:party-003#cp7']!.status).toBe('pending');
    expect(file.decisions['rule:party-003#cp7']!.chosenTier).toBe('priority');
    expect(file.digest).toBe(decisionsDigest(file.decisions));
    expect(validateDecisionsFile(file).valid).toBe(true);
  });

  it('accept / ignore / use_fallback / edit_text / needs_legal / reset semantics and idempotency', () => {
    const reviewId = 'rv_11111111-1111-4111-8111-111111111111';
    let file = createDecisionsFile({ reviewId, items, now: NOW });
    const target = 'rule:pay-001#cp1';

    const result = applyDecisionAction(file, items, { reviewPointId: target, action: 'accept' }, NOW);
    expect(result.changed).toBe(true);
    expect(result.decision.status).toBe('accepted');
    expect(result.decision.chosenTier).toBe('must_hold');
    expect(result.decision.finalText).toBe('建议改法');
    expect(result.decision.needsLegal).toBe(false);
    file = result.file;

    // 幂等：重复相同内容不改变 digest/updatedAt
    const repeated = applyDecisionAction(file, items, { reviewPointId: target, action: 'accept' }, '2026-12-25T00:00:00.000Z');
    expect(repeated.changed).toBe(false);
    expect(repeated.file.digest).toBe(file.digest);
    expect(repeated.file.updatedAt).toBe(NOW);

    // use_fallback → concede 槽
    const fallback = applyDecisionAction(file, items, { reviewPointId: target, action: 'use_fallback' }, NOW);
    expect(fallback.decision.status).toBe('accepted');
    expect(fallback.decision.chosenTier).toBe('concede');
    expect(fallback.decision.finalText).toBe('让步改法');
    expect(fallback.decision.edited).toBe(false);
    file = fallback.file;

    // accept 保留当前 chosenTier/finalText（use_fallback 后接受不得重置回默认）
    const acceptAfterFallback = applyDecisionAction(file, items, { reviewPointId: target, action: 'accept' }, NOW);
    expect(acceptAfterFallback.decision.chosenTier).toBe('concede');
    expect(acceptAfterFallback.decision.finalText).toBe('让步改法');
    file = acceptAfterFallback.file;

    // edit_text 保存 finalText、edited=true（不写 result）
    const edited = applyDecisionAction(file, items, { reviewPointId: target, action: 'edit_text', finalText: '用户编辑改法' }, NOW);
    expect(edited.decision.finalText).toBe('用户编辑改法');
    expect(edited.decision.edited).toBe(true);
    expect(items[0]!.proposedText).toBe('建议改法');
    file = edited.file;

    // accepted 且 finalText 为空 → 拒绝
    expect(() => applyDecisionAction(file, items, { reviewPointId: target, action: 'edit_text', finalText: '   ' }, NOW))
      .toThrowError(DecisionError);
    try {
      applyDecisionAction(file, items, { reviewPointId: target, action: 'edit_text', finalText: '' }, NOW);
    } catch (error) {
      expect((error as DecisionError).code).toBe('EMPTY_FINAL_TEXT');
      expect((error as DecisionError).message).toContain('采纳内容不能为空');
    }

    // needs_legal 显式 set + 幂等
    const marked = applyDecisionAction(file, items, { reviewPointId: target, action: 'needs_legal', needsLegal: true }, NOW);
    expect(marked.decision.needsLegal).toBe(true);
    expect(applyDecisionAction(marked.file, items, { reviewPointId: target, action: 'needs_legal', needsLegal: true }, NOW).changed).toBe(false);
    expect(applyDecisionAction(marked.file, items, { reviewPointId: target, action: 'needs_legal', needsLegal: false }, NOW).decision.needsLegal).toBe(false);
    expect(() => applyDecisionAction(file, items, { reviewPointId: target, action: 'needs_legal' }, NOW)).toThrowError(DecisionError);
    file = marked.file;

    // ignore 不改 needsLegal
    const ignored = applyDecisionAction(file, items, { reviewPointId: target, action: 'ignore' }, NOW);
    expect(ignored.decision.status).toBe('ignored');
    expect(ignored.decision.needsLegal).toBe(true);
    file = ignored.file;

    // reset 恢复默认
    const reset = applyDecisionAction(file, items, { reviewPointId: target, action: 'reset', note: '不保留' }, NOW);
    expect(reset.decision.status).toBe('pending');
    expect(reset.decision.chosenTier).toBe('must_hold');
    expect(reset.decision.finalText).toBe('建议改法');
    expect(reset.decision.edited).toBe(false);
    expect(reset.decision.needsLegal).toBe(false);
    expect(reset.decision.note).toBeUndefined();
  });

  it('rejects use_fallback when no concede slot or same as proposedText', () => {
    const reviewId = 'rv_11111111-1111-4111-8111-111111111111';
    const file = createDecisionsFile({ reviewId, items, now: NOW });
    const same = item({
      reviewPointId: 'rule:same#cp1',
      proposedText: '相同改法',
      fallbackTexts: [{ tier: 'concede', text: '相同改法' }],
    });
    const noConcede = item({
      reviewPointId: 'rule:no-concede#cp1',
      proposedText: '建议',
      fallbackTexts: [{ tier: 'priority', text: '另一档' }],
    });
    expect(resolveConcedeFallback(same)).toMatchObject({ ok: false });
    expect(resolveConcedeFallback(noConcede)).toMatchObject({ ok: false });
    try {
      applyDecisionAction(file, [...items, same], { reviewPointId: same.reviewPointId, action: 'use_fallback' }, NOW);
      throw new Error('should reject');
    } catch (error) {
      expect(error).toBeInstanceOf(DecisionError);
      expect((error as DecisionError).code).toBe('NO_CONCEDE_FALLBACK');
    }
    try {
      applyDecisionAction(file, [...items, noConcede], { reviewPointId: noConcede.reviewPointId, action: 'use_fallback' }, NOW);
      throw new Error('should reject');
    } catch (error) {
      expect((error as DecisionError).code).toBe('NO_CONCEDE_FALLBACK');
    }
  });

  it('recomputes summary counts by decisions: lowConfirm separate, needsLegal only decisions.needsLegal', () => {
    const reviewId = 'rv_11111111-1111-4111-8111-111111111111';
    let file = createDecisionsFile({ reviewId, items, now: NOW });
    const summary = summarizeDecisions(items, file.decisions);
    expect(summary).toMatchObject({ total: 3, mustFix: 1, negotiate: 1, lowConfirm: 1, needsLegal: 1, pending: 3 });

    // low+priority 项即使 needsConfirm 也不进 needsLegal；手动标记才进
    file = applyDecisionAction(file, items, { reviewPointId: 'rule:party-003#cp7', action: 'needs_legal', needsLegal: true }, NOW).file;
    expect(summarizeDecisions(items, file.decisions).needsLegal).toBe(2);
    file = applyDecisionAction(file, items, { reviewPointId: 'rule:gen-001#cp1', action: 'needs_legal', needsLegal: false }, NOW).file;
    expect(summarizeDecisions(items, file.decisions).needsLegal).toBe(1);
    file = applyDecisionAction(file, items, { reviewPointId: 'rule:pay-001#cp1', action: 'accept' }, NOW).file;
    expect(summarizeDecisions(items, file.decisions)).toMatchObject({ accepted: 1, pending: 2, needsLegal: 1 });

    // 与 ReviewResultPackage.summary 兼容重算
    const parsed = parseReviewPackage({
      schemaVersion: 2,
      reviewId,
      sessionId: 's',
      seedVersion: 'x',
      configVersion: null,
      configSource: 'builtin',
      lawLibraryVersion: '',
      generatedAt: NOW,
      status: 'completed',
      input: {
        contractType: 'other',
        contractTypeSource: 'fallback',
        contractTypeConfidence: 0.2,
        myRole: 'party_b',
        businessLines: [],
        checklistLabel: '通用内置清单',
      },
      document: { fileName: 'a.txt', kind: 'txt', parserVersion: 'v1' },
      summary: { total: 3, mustFix: 1, negotiate: 1, lowConfirm: 1, needsLegal: 1, byCategory: {} },
      elements: { parties: [], paymentNodes: [], attachments: [] },
      templateCheck: {
        template: null, templateAccess: 'none', comparisonEnabled: false, status: 'skipped', reason: 'no_template',
        lockedClauseCount: 0, fillableFieldCount: 0,
        usesCurrentTemplate: { verdict: 'unknown', reason: 'n/a', threshold: 0.6 },
        locked: { total: 0, passed: 0, changed: 0, missing: 0 },
        fillable: { total: 0, filled: 0, missing: 0, optionalMissing: 0, unresolved: 0 },
      },
      items,
      knowledgeStatus: {
        configured: false, available: false, datasetIds: [], datasets: [], missingDatasetCount: 0,
        datasetIdsEmptySemantics: 'none', topK: 8, similarityThreshold: 0.55, retrievedChunks: 0,
      },
      lawLibraryStatus: { versionAligned: true, snapshotValid: true, configVersion: null, snapshotId: '', snapshotVersion: '', snapshotSource: 'none' },
      diagnostics: {
        droppedUnverified: 0, fuzzyAnchored: 0, gradeOverridden: 0, failedGroups: 0, droppedCitations: 0,
        skippedRules: 0, skippedCheckers: 0, unknownSeedRuleIds: [], templateChecksSkipped: true, unboundFillableUnresolved: 0,
      },
    });
    expect(parsed.kind).toBe('v2');
    if (parsed.kind === 'v2') {
      const recomputed = recomputeResultSummary(parsed.package, file.decisions);
      expect(recomputed.total).toBe(3);
      expect(recomputed.mustFix).toBe(1);
      expect(recomputed.negotiate).toBe(1);
      expect(recomputed.lowConfirm).toBe(1);
      expect(recomputed.needsLegal).toBe(1);
    }
  });

  it('validates decisions file integrity (digest/corrupt) and fills missing items without overwriting', () => {
    const reviewId = 'rv_11111111-1111-4111-8111-111111111111';
    const file = createDecisionsFile({ reviewId, items: [items[0]!], now: NOW });
    expect(validateDecisionsFile(file).valid).toBe(true);
    const tampered = { ...file, digest: '0'.repeat(64) };
    expect(validateDecisionsFile(tampered).valid).toBe(false);
    expect(validateDecisionsFile({ ...file, schemaVersion: 2 }).valid).toBe(false);

    const ensured = ensureDecisionsForItems(file, items, NOW);
    expect(ensured.changed).toBe(true);
    expect(Object.keys(ensured.file.decisions)).toHaveLength(3);
    expect(ensured.file.decisions['rule:gen-001#cp1']!.needsLegal).toBe(true);
    expect(ensured.file.decisions['rule:party-003#cp7']!.needsLegal).toBe(false);
    expect(ensureDecisionsForItems(ensured.file, items, NOW).changed).toBe(false);
  });
});
