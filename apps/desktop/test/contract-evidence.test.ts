import { describe, expect, it } from 'vitest';
import { loadSeed } from '../shared/contract-review/seed/load.js';
import { resolveEffectiveRules } from '../shared/contract-review/rules/resolve.js';
import type { EffectiveRule } from '../shared/contract-review/rules/schema.js';
import { structureFromText } from './contract-fixture-helpers.js';
import {
  recheckReviewItems,
  type RecheckKnowledgeChunk,
  type ReviewDraft,
} from '../shared/contract-review/evidence/recheck.js';
import { buildDeterministicReviewItem } from '../shared/contract-review/engine/review-item.js';
import { loadBundledLawSnapshot } from '../shared/contract-review/law/snapshot.js';
import type { LawHit } from '../shared/contract-review/law/lookup.js';
import { defaultDecisionsMap } from '../shared/contract-review/decisions.js';

const seed = loadSeed();
const effective = resolveEffectiveRules(seed, null, { contractType: 'other', myRole: 'party_b' });
const ruleOf = (id: string): EffectiveRule => effective.rules.find((rule) => rule.id === id)!;

const CONTRACT = [
  '第1条 付款',
  '甲方应在收到乙方开具的合法有效发票后三十个工作日内支付全部合同款项。',
  '第2条 重复条款',
  '本条款为重复文本。',
  '第3条 再次重复',
  '本条款为重复文本。',
].join('\n');

const QUOTE = '甲方应在收到乙方开具的合法有效发票后三十个工作日内支付全部合同款项。';
const MULTI_QUOTE = '本条款为重复文本。';
const FUZZY_QUOTE = '甲方应在收到乙方开具的合法有效发票后三十个工作日内给付全部合同款项。';

function lawHitFixture(): { hit: LawHit; snapshot: ReturnType<typeof loadBundledLawSnapshot> } {
  const snapshot = loadBundledLawSnapshot();
  const entry = snapshot.entries.find((item) => item.text.length >= 12)!;
  return {
    snapshot,
    hit: {
      entryId: entry.entry_id,
      checksum: entry.checksum,
      lawName: entry.law_name,
      articleNo: entry.article_no,
      version: snapshot.version,
      quote: entry.text,
    },
  };
}

const K_CHUNKS: RecheckKnowledgeChunk[] = [
  {
    refId: 'k1',
    chunkId: 'chunk-1',
    documentId: 'doc-1',
    documentName: '公司合同管理办法.pdf',
    datasetId: 'ds_policies',
    quote: '公司要求付款账期不得超过三十个工作日。',
    score: 0.82,
  },
];

describe('evidence recheck: quote回查/降级/锁级/改法权威/法条/知识/去重', () => {
  it('unique exact match corrects charStart/charEnd/page/paragraph/clauseNo and verifies', () => {
    const structure = structureFromText(CONTRACT);
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      llmDrafts: [{ ruleId: 'pay-001', checkpointRef: 'cp1', quote: QUOTE, rationale: '金额/付款条款风险', confidence: 0.9 }],
    });
    expect(out.items).toHaveLength(1);
    const item = out.items[0]!;
    expect(item.source).toBe('llm');
    expect(item.quote).toBe(QUOTE);
    expect(structure.text.slice(item.anchor.charStart, item.anchor.charEnd)).toBe(QUOTE);
    expect(item.anchor.verified).toBe(true);
    expect(item.anchor.confidence).toBe('exact');
    expect(item.anchor.paragraph).toBe(1);
    expect(item.anchor.clauseNo).toContain('第1条');
    expect(item.needsConfirm).toBe(false);
    expect(item.escalation.required).toBe(false);
    expect(item.evidence.some((e) => e.kind === 'contract')).toBe(true);
    expect(item.evidence.some((e) => e.kind === 'rule' && e.ruleId === 'pay-001')).toBe(true);
    expect(out.diagnostics.droppedUnverified).toBe(0);
  });

  it('multiple matches degrade to needsConfirm/escalation but never legalConfirmDefault', () => {
    const structure = structureFromText(CONTRACT);
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      llmDrafts: [{ ruleId: 'party-003', checkpointRef: 'cp1', quote: MULTI_QUOTE, rationale: '重复' }],
    });
    expect(out.items).toHaveLength(1);
    const item = out.items[0]!;
    expect(item.anchor.ambiguous).toBe(true);
    expect(item.anchor.verified).toBe(false);
    expect(item.needsConfirm).toBe(true);
    expect(item.escalation.required).toBe(true);
    expect(item.escalation.reason).toContain('多处匹配');
    expect(item.legalConfirmDefault).toBe(false);
    const decisions = defaultDecisionsMap(out.items, '2026-12-24T00:00:00.000Z');
    expect(decisions[item.reviewPointId]!.needsLegal).toBe(false);
  });

  it('fuzzy match (>=0.9 unique) is accepted as fuzzy + needsConfirm/fuzzyAnchored; non-match is dropped', () => {
    const structure = structureFromText(CONTRACT);
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      llmDrafts: [
        { ruleId: 'pay-001', checkpointRef: 'cp1', quote: FUZZY_QUOTE, rationale: '近似匹配' },
        { ruleId: 'pay-001', checkpointRef: 'cp1', quote: '这是一句完全不存在的编造引用内容。', rationale: '不存在' },
      ],
    });
    expect(out.items).toHaveLength(1);
    const item = out.items[0]!;
    expect(item.anchor.confidence).toBe('fuzzy');
    expect(item.anchor.verified).toBe(false);
    expect(item.needsConfirm).toBe(true);
    expect(item.escalation.required).toBe(true);
    expect(item.legalConfirmDefault).toBe(false);
    expect(structure.text.slice(item.anchor.charStart, item.anchor.charEnd)).toBe(item.quote);
    expect(out.diagnostics.fuzzyAnchored).toBe(1);
    expect(out.diagnostics.droppedUnverified).toBe(1);
  });

  it('LLM cannot override severity/tier; grade lock records gradeOverridden; low+priority never legal', () => {
    const structure = structureFromText(CONTRACT);
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      llmDrafts: [{
        ruleId: 'gen-002',
        checkpointRef: 'cp1',
        quote: QUOTE,
        rationale: '试图降级',
        severity: 'low',
        negotiationTier: 'concede',
      }],
    });
    const item = out.items[0]!;
    expect(item.ruleId).toBe('gen-002');
    expect(item.severity).toBe(ruleOf('gen-002').severity);
    expect(item.negotiationTier).toBe(ruleOf('gen-002').defaultTier);
    expect(out.diagnostics.gradeOverridden).toBe(1);

    const lowRule: EffectiveRule = {
      ...ruleOf('party-003'),
      id: 'low-priority-rule',
      severity: 'low',
      defaultTier: 'priority',
      negotiationTier: 'priority',
      revisions: { a: 'A', b: '建议改法 B', c: '让步版 C' },
    };
    const lowOut = recheckReviewItems({
      structure,
      effectiveRules: [lowRule],
      llmDrafts: [{ ruleId: lowRule.id, checkpointRef: 'cp1', quote: QUOTE, rationale: '低风险' }],
    });
    const lowItem = lowOut.items[0]!;
    expect(lowItem.severity).toBe('low');
    expect(lowItem.needsConfirm).toBe(true);
    expect(lowItem.escalation.required).toBe(true);
    expect(lowItem.legalConfirmDefault).toBe(false);
    const decisions = defaultDecisionsMap(lowOut.items, '2026-12-24T00:00:00.000Z');
    expect(decisions[lowItem.reviewPointId]!.needsLegal).toBe(false);
  });

  it('proposedText is authoritative from rule slot; LLM only fills when rule slot is empty; fallbackTexts dedupe', () => {
    const structure = structureFromText(CONTRACT);
    const rule = ruleOf('party-003');
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      llmDrafts: [{
        ruleId: 'party-003',
        checkpointRef: 'cp1',
        quote: QUOTE,
        rationale: '建议',
        proposedText: '模型自拟改法（不应覆盖规则槽）',
      }],
    });
    const item = out.items[0]!;
    expect(item.proposedText).toBe(rule.revisions.b);
    expect(item.proposedText).not.toContain('模型自拟');
    expect(item.fallbackTexts.map((entry) => entry.tier)).toEqual(['must_hold', 'concede']);
    // fallback 去重：三槽相同则无 fallback，且 proposedText 为空槽时允许 LLM 最小改动
    const emptyRule: EffectiveRule = {
      ...rule,
      id: 'empty-slot-rule',
      revisions: { a: '', b: '', c: '' },
      defaultTier: 'priority',
      negotiationTier: 'priority',
    };
    const emptyOut = recheckReviewItems({
      structure,
      effectiveRules: [emptyRule],
      llmDrafts: [{ ruleId: emptyRule.id, checkpointRef: 'cp1', quote: QUOTE, rationale: '', proposedText: '最小改动：改为三十日' }],
    });
    expect(emptyOut.items[0]!.proposedText).toBe('最小改动：改为三十日');
    expect(emptyOut.items[0]!.fallbackTexts).toEqual([]);

    const tooLong = recheckReviewItems({
      structure,
      effectiveRules: [emptyRule],
      llmDrafts: [{ ruleId: emptyRule.id, checkpointRef: 'cp1', quote: QUOTE, rationale: '', proposedText: '超'.repeat(QUOTE.length * 3 + 5) }],
    });
    expect(tooLong.items[0]!.proposedText).toBe('');
  });

  it('merges LLM draft into deterministic finding without changing proposedText/severity/tier; deterministic never lost', () => {
    const structure = structureFromText(CONTRACT);
    const rule = ruleOf('pay-001');
    const cp = rule.checkPoints[0]!;
    const start = structure.text.indexOf(QUOTE);
    const deterministic = buildDeterministicReviewItem({
      rule,
      checkPointId: cp.id,
      quote: QUOTE,
      anchor: { charStart: start, charEnd: start + QUOTE.length, verified: true, confidence: 'exact' },
      rationale: '确定性：金额大小写不一致',
    });
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      deterministicFindings: [deterministic],
      llmDrafts: [{
        ruleId: 'pay-001',
        checkpointRef: cp.id,
        quote: QUOTE,
        rationale: '模型补充：建议核对大小写金额',
        proposedText: '模型改法不得覆盖',
        severity: 'low',
        negotiationTier: 'concede',
      }],
    });
    expect(out.items).toHaveLength(1);
    const item = out.items[0]!;
    expect(item.source).toBe('deterministic+llm');
    expect(item.proposedText).toBe(rule.revisions.a);
    expect(item.severity).toBe(rule.severity);
    expect(item.negotiationTier).toBe(rule.defaultTier);
    expect(item.rationale).toContain('确定性');
    expect(item.rationale).toContain('模型补充');
    expect(out.diagnostics.gradeOverridden).toBe(1);
    expect(out.summary.total).toBe(1);
    expect(out.summary.mustFix).toBe(1);

    // LLM 省略确定性项时确定性发现仍在
    const onlyDet = recheckReviewItems({
      structure,
      effectiveRules: effective,
      deterministicFindings: [deterministic],
      llmDrafts: [],
    });
    expect(onlyDet.items).toHaveLength(1);
    expect(onlyDet.items[0]!.source).toBe('deterministic');
    expect(onlyDet.items[0]!.severity).toBe(rule.severity);
  });

  it('validates legal citations against hit set/snapshot; drops unbound/old/fabricated; empty hits -> not_found', () => {
    const structure = structureFromText(CONTRACT);
    const { hit, snapshot } = lawHitFixture();
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      lawHits: [hit],
      lawSnapshot: snapshot,
      llmDrafts: [{
        ruleId: 'pay-001',
        checkpointRef: 'cp1',
        quote: QUOTE,
        rationale: '引用法条',
        lawRefIds: [hit.entryId, 'fabricated-entry', 'civil-99999'],
      }],
    });
    const item = out.items[0]!;
    expect(item.legalBasisStatus).toBe('found');
    expect(item.legalBasisRefs).toHaveLength(1);
    expect(item.legalBasisRefs[0]).toMatchObject({
      entryId: hit.entryId,
      checksum: hit.checksum,
      lawName: hit.lawName,
      articleNo: hit.articleNo,
      version: snapshot.version,
    });
    expect(item.evidence.some((e) => e.kind === 'law' && e.ref.entryId === hit.entryId)).toBe(true);
    expect(out.diagnostics.droppedCitations).toBeGreaterThanOrEqual(2);

    const noHits = recheckReviewItems({
      structure,
      effectiveRules: effective,
      lawHits: [],
      lawSnapshot: snapshot,
      llmDrafts: [{ ruleId: 'pay-001', checkpointRef: 'cp1', quote: QUOTE, rationale: '无法条依据', lawRefIds: ['civil-509'] }],
    });
    expect(noHits.items[0]!.legalBasisStatus).toBe('not_found');
    expect(noHits.items[0]!.legalBasisRefs).toEqual([]);
    expect(noHits.diagnostics.droppedCitations).toBe(1);

    // 旧法/库外条号不在本次命中集 → 丢弃；篡改 checksum 也被 validateCitations 拦截
    const tampered = { ...hit, checksum: 'f'.repeat(64) };
    const tamperedOut = recheckReviewItems({
      structure,
      effectiveRules: effective,
      lawHits: [tampered],
      lawSnapshot: snapshot,
      llmDrafts: [{ ruleId: 'pay-001', checkpointRef: 'cp1', quote: QUOTE, rationale: '篡改', lawRefIds: [tampered.entryId] }],
    });
    expect(tamperedOut.items[0]!.legalBasisRefs).toEqual([]);
    expect(tamperedOut.items[0]!.legalBasisStatus).toBe('not_found');
  });

  it('rewrites knowledge evidence from retrieval chunks and drops unknown refIds', () => {
    const structure = structureFromText(CONTRACT);
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      knowledgeChunks: K_CHUNKS,
      llmDrafts: [{
        ruleId: 'pay-001',
        checkpointRef: 'cp1',
        quote: QUOTE,
        rationale: '知识依据',
        knowledgeRefIds: ['k1', 'k-missing'],
      }],
    });
    const item = out.items[0]!;
    const knowledgeEvidence = item.evidence.filter((e) => e.kind === 'knowledge');
    expect(knowledgeEvidence).toHaveLength(1);
    expect(knowledgeEvidence[0]).toMatchObject({
      kind: 'knowledge',
      datasetId: 'ds_policies',
      documentId: 'doc-1',
      documentName: '公司合同管理办法.pdf',
      quote: K_CHUNKS[0]!.quote,
    });
  });

  it('dedupes identical LLM drafts and keeps unknown rule drafts dropped', () => {
    const structure = structureFromText(CONTRACT);
    const drafts: ReviewDraft[] = [
      { ruleId: 'pay-001', checkpointRef: 'cp1', quote: QUOTE, rationale: '第一次' },
      { ruleId: 'pay-001', checkpointRef: 'cp1', quote: QUOTE, rationale: '第二次重复' },
      { ruleId: 'rule-not-in-list', checkpointRef: 'cp1', quote: QUOTE, rationale: '未知规则' },
    ];
    const out = recheckReviewItems({ structure, effectiveRules: effective, llmDrafts: drafts });
    expect(out.items).toHaveLength(1);
    expect(out.items[0]!.ruleId).toBe('pay-001');
    expect(out.droppedUnknownRules).toBe(1);
  });
});
