import { describe, expect, it } from 'vitest';
import {
  parseReviewPackage,
  validateReviewPackage,
  normalizeReviewPackage,
} from '../shared/contract-review/result/schema.js';
import { parseReviewPackage as parseFromEntry } from '../shared/contract-review/result/parse.js';
import type { ReviewResultPackage } from '../shared/contract-review/domain.js';

function basePackage(): ReviewResultPackage {
  return {
    schemaVersion: 2,
    reviewId: 'rv_11111111-1111-4111-8111-111111111111',
    sessionId: 'sess-1',
    seedVersion: '2026.12.0',
    configVersion: 3,
    configSource: 'enterprise',
    configUpdatedAt: '2026-12-22T16:40:12+08:00',
    lawLibraryVersion: '2026.12',
    generatedAt: '2026-12-24T10:00:00.000Z',
    status: 'completed',
    input: {
      contractType: 'software',
      contractTypeSource: 'detected',
      contractTypeConfidence: 0.8,
      myRole: 'party_b',
      myRoleLabel: '乙方',
      businessLines: [],
      template: null,
      checklistLabel: '企业审查清单',
    },
    document: {
      fileName: 'contract.txt',
      kind: 'txt',
      sha256: 'a'.repeat(64),
      parserVersion: 'doc-struct-v1',
    },
    summary: {
      total: 1,
      mustFix: 0,
      negotiate: 0,
      lowConfirm: 0,
      needsLegal: 0,
      byCategory: { general: 1 },
    },
    elements: { parties: [], paymentNodes: [], attachments: [] },
    templateCheck: {
      template: null,
      templateAccess: 'none',
      comparisonEnabled: false,
      status: 'skipped',
      reason: 'no_template',
      lockedClauseCount: 0,
      fillableFieldCount: 0,
      usesCurrentTemplate: { verdict: 'unknown', reason: 'n/a', threshold: 0.6 },
      locked: { total: 0, passed: 0, changed: 0, missing: 0 },
      fillable: { total: 0, filled: 0, missing: 0, optionalMissing: 0, unresolved: 0 },
    },
    items: [{
      reviewPointId: 'rule:gen-002#cp1',
      ruleId: 'gen-002',
      checkPointId: 'cp1',
      category: 'general',
      severity: 'medium',
      negotiationTier: 'priority',
      anchor: { charStart: 0, charEnd: 10, verified: true, confidence: 'exact' },
      quote: '第1条 总则',
      rationale: '理由',
      legalBasisStatus: 'not_found',
      legalBasisRefs: [],
      proposedText: '建议改法',
      fallbackTexts: [{ tier: 'must_hold', text: '必须坚持改法' }],
      confidence: 0.9,
      needsConfirm: false,
      legalConfirmDefault: false,
      escalation: { required: false },
      evidence: [
        { kind: 'rule', ruleId: 'gen-002', title: '总则' },
        { kind: 'contract', quote: '第1条 总则', anchor: { charStart: 0, charEnd: 10 } },
      ],
      source: 'deterministic',
    }],
    knowledgeStatus: {
      configured: false,
      available: false,
      datasetIds: [],
      datasets: [],
      missingDatasetCount: 0,
      datasetIdsEmptySemantics: 'none',
      topK: 8,
      similarityThreshold: 0.55,
      retrievedChunks: 0,
      degradedReason: 'no_binding',
    },
    lawLibraryStatus: {
      versionAligned: true,
      snapshotValid: true,
      configVersion: '2026.12',
      configChecksum: 'b'.repeat(64),
      snapshotId: 'prc-contract-law',
      snapshotVersion: '2026.12',
      snapshotChecksum: 'b'.repeat(64),
      snapshotSource: 'bundled',
    },
    diagnostics: {
      droppedUnverified: 0,
      fuzzyAnchored: 0,
      gradeOverridden: 0,
      failedGroups: 0,
      droppedCitations: 0,
      skippedRules: 0,
      skippedCheckers: 0,
      unknownSeedRuleIds: [],
      templateChecksSkipped: true,
      templateCheckSkipReason: 'no_template',
      unboundFillableUnresolved: 0,
    },
  };
}

describe('review result schema v2', () => {
  it('accepts a valid v2 package, preserves unknown fields, and normalizes summary counts', () => {
    const raw = { ...basePackage(), futureField: { hello: 'world' } } as unknown as Record<string, unknown>;
    const parsed = parseReviewPackage(raw);
    expect(parsed.kind).toBe('v2');
    if (parsed.kind !== 'v2') return;
    expect(parsed.package.reviewId).toBe('rv_11111111-1111-4111-8111-111111111111');
    expect(parsed.package.items).toHaveLength(1);
    expect(parsed.package.items[0]!.evidence).toHaveLength(2);
    expect((parsed.package as unknown as Record<string, unknown>).futureField).toEqual({ hello: 'world' });
    expect(validateReviewPackage(raw).valid).toBe(true);
    expect(parseFromEntry(raw).kind).toBe('v2');

    const badSummary = { ...basePackage(), summary: { ...basePackage().summary, total: 99 } };
    const normalized = normalizeReviewPackage(badSummary);
    expect(normalized.summary.total).toBe(1);
    expect(normalized.summary.mustFix).toBe(0);
  });

  it('rejects items with missing/empty/malformed evidence (拒绝丢失证据)', () => {
    const missing = basePackage() as any;
    delete missing.items[0].evidence;
    expect(parseReviewPackage(missing).kind).toBe('invalid');

    const empty = basePackage() as any;
    empty.items[0].evidence = [];
    const parsed = parseReviewPackage(empty);
    expect(parsed.kind).toBe('invalid');
    if (parsed.kind === 'invalid') expect(parsed.error).toContain('证据不得为空');

    const badEvidence = basePackage() as any;
    badEvidence.items[0].evidence.push({ kind: 'law', ref: { entryId: '' } });
    expect(parseReviewPackage(badEvidence).kind).toBe('invalid');

    const badKind = basePackage() as any;
    badKind.items[0].evidence = [{ kind: 'unknown' }];
    expect(parseReviewPackage(badKind).kind).toBe('invalid');

    // 只有规则证据、丢失合同原文证据 → 拒绝
    const noContractEvidence = basePackage() as any;
    noContractEvidence.items[0].evidence = [{ kind: 'rule', ruleId: 'gen-002', title: '总则' }];
    const missingContract = parseReviewPackage(noContractEvidence);
    expect(missingContract.kind).toBe('invalid');
    if (missingContract.kind === 'invalid') expect(missingContract.error).toContain('缺少合同原文证据');
  });

  it('rejects illegal legalBasis state and mismatched configVersion/configSource pairs', () => {
    const illegal = basePackage() as any;
    illegal.items[0].legalBasisStatus = 'found';
    illegal.items[0].legalBasisRefs = [];
    expect(parseReviewPackage(illegal).kind).toBe('invalid');

    const builtinVersion = basePackage() as any;
    builtinVersion.configSource = 'builtin';
    builtinVersion.configVersion = 3;
    expect(parseReviewPackage(builtinVersion).kind).toBe('invalid');

    const enterpriseNull = basePackage() as any;
    enterpriseNull.configVersion = null;
    expect(parseReviewPackage(enterpriseNull).kind).toBe('invalid');

    const builtinOk = basePackage() as any;
    builtinOk.configSource = 'builtin';
    builtinOk.configVersion = null;
    expect(parseReviewPackage(builtinOk).kind).toBe('v2');
  });

  it('rejects restricted template metadata leaks (forbidden/missing name/version)', () => {
    const leak = basePackage() as any;
    leak.templateCheck.templateAccess = 'forbidden';
    leak.templateCheck.status = 'unavailable';
    leak.templateCheck.reason = 'template_forbidden';
    leak.templateCheck.template = { templateId: 'tpl_x', version: '2026.12' };
    expect(parseReviewPackage(leak).kind).toBe('invalid');

    const inputLeak = basePackage() as any;
    inputLeak.input.template = { templateAccess: 'missing', templateId: 'tpl_x', version: '2026.12' };
    expect(parseReviewPackage(inputLeak).kind).toBe('invalid');

    const okRestricted = basePackage() as any;
    okRestricted.templateCheck.templateAccess = 'forbidden';
    okRestricted.templateCheck.status = 'unavailable';
    okRestricted.templateCheck.reason = 'template_forbidden';
    okRestricted.templateCheck.template = { templateId: 'tpl_x' };
    expect(parseReviewPackage(okRestricted).kind).toBe('v2');
  });

  it('returns legacy for old v1 riskFindings/comparisons without fabricating evidence', () => {
    const v1 = {
      riskFindings: [{ id: 'r1', title: '付款', level: 'high' }],
      report: { title: '合同审核报告', sections: [] },
    };
    const parsed = parseReviewPackage(v1);
    expect(parsed.kind).toBe('legacy');
    if (parsed.kind === 'legacy') {
      expect(parsed.findings).toHaveLength(1);
      expect(parsed.report).toEqual({ title: '合同审核报告', sections: [] });
    }
    const legacySwitch = { riskFindings: [], comparisons: [{ 条款: 'x' }] };
    expect(parseReviewPackage(legacySwitch).kind).toBe('legacy');
  });

  it('returns human-readable invalid for malformed input/unsupported version', () => {
    expect(parseReviewPackage(null).kind).toBe('invalid');
    expect(parseReviewPackage('string').kind).toBe('invalid');
    expect(parseReviewPackage({ schemaVersion: 3 }).kind).toBe('invalid');
    const bad = parseReviewPackage({ schemaVersion: 2, reviewId: '' });
    expect(bad.kind).toBe('invalid');
    if (bad.kind === 'invalid') expect(bad.error).not.toContain('at Object');
  });
});
