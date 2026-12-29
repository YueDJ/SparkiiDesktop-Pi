/**
 * B1：缺失条款不得以签署区作为原文证据。
 *  - 确定性缺失 finding 走 unlocated（空 quote / verified=false / anchorStatus=unlocated）；
 *  - 模型给出真实 quote 时合并为 1 条（确定性+llm），不再生成 #2 重复项；
 *  - 模型整组失败（无 draft）时保留 unlocated 项。
 */
import { describe, it, expect } from 'vitest';
import { evaluateContract } from '../shared/contract-review/engine/evaluate.js';
import { recheckReviewItems } from '../shared/contract-review/evidence/recheck.js';
import { loadSeed } from '../shared/contract-review/seed/load.js';
import { resolveEffectiveRules } from '../shared/contract-review/rules/resolve.js';
import { structureFromText } from './contract-fixture-helpers.js';

const SIG_RE = /授权代表（签字）|签署日期|甲方（盖章）|乙方（盖章）/;

function effectiveForProcurement() {
  return resolveEffectiveRules(loadSeed(), null, {
    contractType: 'procurement',
    myRole: 'party_b',
    businessLines: ['bim', 'software', 'procurement'],
  });
}

function evaluateText(text: string) {
  const structure = structureFromText(text);
  const effective = effectiveForProcurement();
  const evaluation = evaluateContract({
    structure,
    effectiveRules: effective,
    input: { contractType: 'procurement', myRole: 'party_b', businessLines: ['bim', 'software', 'procurement'] },
    company: null,
  });
  return { structure, effective, evaluation };
}

const REAL_SCOPE_QUOTE = '1.1 本合同标的包括设备供货、包装、运输、安装调试、培训及质保期内售后服务。';
const CONTRACT_TEXT = [
  '第1条 总则',
  REAL_SCOPE_QUOTE,
  '第2条 其他',
  '2.1 其他约定。',
  '甲方（盖章）：某公司',
  '授权代表（签字）：程望舒',
  '签署日期：2027年3月15日',
].join('\n');
const SIGNATURE_START = CONTRACT_TEXT.indexOf('甲方（盖章）');

describe('B1 缺失条款 unlocated 与模型真实 quote 合并', () => {
  it('确定性缺失条款 finding 为 unlocated，quote 不得是签署行、anchor 不得落签署区', () => {
    const { evaluation } = evaluateText(CONTRACT_TEXT);
    const missing = evaluation.findings.filter((finding) => finding.ruleId === 'scope-001' && finding.checkPointId === 'scope-001-cp1');
    expect(missing).toHaveLength(1);
    const finding = missing[0]!;
    expect(finding.quote).toBe('');
    expect(finding.quote).not.toMatch(SIG_RE);
    expect(finding.unlocated).toBe(true);
    expect(finding.anchor.verified).toBe(false);
    expect(finding.anchor.charStart).toBe(0);
    expect(finding.anchor.charEnd).toBe(0);
    expect(finding.anchor.charStart).toBeLessThan(SIGNATURE_START);
    expect(finding.rationale).toContain('缺失条款主题');
    expect(finding.details?.anchorStatus).toBe('unlocated');
    // 同类缺失分支（rate.threshold missing_penalty）也不得回退签署行。
    for (const item of evaluation.findings) {
      if (!String(item.rationale ?? '').includes('缺失条款主题')) continue;
      expect(item.quote, `${item.reviewPointId} must not quote signature`).not.toMatch(SIG_RE);
      expect(item.anchor.charStart, `${item.reviewPointId} anchor must not be in signature area`).toBeLessThan(SIGNATURE_START);
    }
  });

  it('模型给出真实 quote：与确定性 unlocated 项合并为 1 条（无 #2 重复），使用模型真实位置', () => {
    const { structure, effective, evaluation } = evaluateText(CONTRACT_TEXT);
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      deterministicFindings: evaluation.findings,
      llmDrafts: [{
        ruleId: 'scope-001',
        checkpointRef: 'scope-001-cp1',
        quote: REAL_SCOPE_QUOTE,
        rationale: '模型定位到第1条服务范围正文。',
      }],
      lawHits: [],
    });
    const scopeItems = out.items.filter((item) => item.ruleId === 'scope-001' && item.checkPointId === 'scope-001-cp1');
    expect(scopeItems).toHaveLength(1);
    const item = scopeItems[0]!;
    expect(item.reviewPointId).not.toContain('#2');
    expect(item.source).toBe('deterministic+llm');
    expect(item.quote).toBe(REAL_SCOPE_QUOTE);
    expect(item.quote).not.toMatch(SIG_RE);
    expect(item.unlocated).toBeUndefined();
    expect(item.anchor.clauseNo).toBe('第1条');
    expect(item.anchor.verified).toBe(true);
    expect(item.anchor.charStart).toBe(CONTRACT_TEXT.indexOf(REAL_SCOPE_QUOTE));
    expect(item.details?.anchorStatus).toBe('located');
    // 所有缺失条款项不得把签名行当 quote（模型自己的签署页规则除外，这里仅看缺失条款主题）。
    for (const candidate of out.items.filter((i) => i.rationale.includes('缺失条款主题'))) {
      expect(candidate.quote, candidate.reviewPointId).not.toMatch(SIG_RE);
    }
  });

  it('模型整组失败（无 draft）：确定性缺失项保留为 unlocated，needsConfirm/escalation 为真', () => {
    const { structure, effective, evaluation } = evaluateText(CONTRACT_TEXT);
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      deterministicFindings: evaluation.findings,
      llmDrafts: [],
      lawHits: [],
    });
    const scopeItems = out.items.filter((item) => item.ruleId === 'scope-001' && item.checkPointId === 'scope-001-cp1');
    expect(scopeItems).toHaveLength(1);
    const item = scopeItems[0]!;
    expect(item.unlocated).toBe(true);
    expect(item.quote).toBe('');
    expect(item.anchor.verified).toBe(false);
    expect(item.needsConfirm).toBe(true);
    expect(item.escalation.required).toBe(true);
    expect(item.details?.anchorStatus).toBe('unlocated');
    expect(item.source).toBe('deterministic');
  });

  it('rate.threshold missing_penalty 缺失分支也走 unlocated 而非签署行', () => {
    const { structure, effective, evaluation } = evaluateText('第1条 总则\n双方友好合作。\n甲方（盖章）：A\n乙方（盖章）：B');
    const check = evaluation.findings.find((item) => item.ruleId === 'breach-001' && item.checkPointId === 'breach-001-cp1');
    expect(check).toBeDefined();
    expect(check!.quote).toBe('');
    expect(check!.unlocated).toBe(true);
    expect(check!.details?.anchorStatus).toBe('unlocated');
    expect(check!.quote).not.toMatch(SIG_RE);
    const out = recheckReviewItems({
      structure,
      effectiveRules: effective,
      deterministicFindings: evaluation.findings,
      llmDrafts: [],
      lawHits: [],
    });
    const kept = out.items.find((item) => item.ruleId === 'breach-001' && item.checkPointId === 'breach-001-cp1');
    expect(kept?.unlocated).toBe(true);
    expect(kept?.quote).toBe('');
  });
});
