import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument } from '@sparkii/connectors';
import { splitClauses } from '../shared/contract-review/engine/clause-split.js';
import { detectContractType } from '../shared/contract-review/engine/contract-type.js';
import {
  detectMyRoleFromElements,
  extractElements,
  parseChineseAmount,
} from '../shared/contract-review/engine/extract-elements.js';
import { evaluateContract } from '../shared/contract-review/engine/evaluate.js';
import { loadSeed } from '../shared/contract-review/seed/load.js';
import { resolveEffectiveRules } from '../shared/contract-review/rules/resolve.js';
import {
  FIXTURES_ROOT,
  loadGoldenText,
  structureFromText,
} from './contract-fixture-helpers.js';

const seed = loadSeed();

function resolveFor(contractType: any, myRole: any, businessLines: any[]) {
  return resolveEffectiveRules(seed, null, { contractType, myRole, businessLines });
}

function evaluateText(
  text: string,
  opts: {
    contractType?: any;
    myRole?: any;
    businessLines?: any[];
    company?: any;
    template?: any;
  } = {},
) {
  const contractType = opts.contractType ?? 'other';
  const myRole = opts.myRole ?? 'party_b';
  const businessLines = opts.businessLines ?? [];
  const structure = structureFromText(text);
  const effective = resolveFor(contractType, myRole, businessLines);
  const evaluation = evaluateContract({
    structure,
    effectiveRules: effective,
    input: { contractType, myRole, businessLines },
    company: opts.company,
    ...(opts.template !== undefined ? { template: opts.template } : {}),
  });
  return { structure, effective, evaluation };
}

describe('contract type detection (B12 closed set)', () => {
  it('detects the five golden types deterministically with confidence/source', async () => {
    const cases: Array<{ golden: string; file: string; expected: string }> = [
      { golden: 'golden-bim-01', file: 'contract.txt', expected: 'bim' },
      { golden: 'golden-software-01', file: 'contract.txt', expected: 'software' },
      { golden: 'golden-nda-01', file: 'contract.txt', expected: 'nda' },
      { golden: 'golden-subcontract-01', file: 'contract.txt', expected: 'subcontract' },
      { golden: 'golden-procurement-01', file: 'contract.docx', expected: 'procurement' },
    ];
    for (const entry of cases) {
      const filePath = join(FIXTURES_ROOT, 'golden', entry.golden, entry.file);
      let text: string;
      if (entry.file.endsWith('.docx')) {
        const parsed = await parseDocument(filePath);
        text = parsed.text;
      } else {
        text = readFileSync(filePath, 'utf8');
      }
      const detection = detectContractType({
        structure: structureFromText(text),
        fileName: `${entry.golden}.${entry.file.split('.').pop()}`,
      });
      expect(detection.contractType, entry.golden).toBe(entry.expected);
      expect(detection.source).toBe('detected');
      expect(detection.confidence).toBeGreaterThan(0.5);
    }
  });

  it('falls back to other for unknown/ambiguous contracts (never default software)', () => {
    const unknown = detectContractType({
      structure: structureFromText('合作协议\n双方就共同事项达成一致。'),
    });
    expect(unknown.contractType).toBe('other');
    expect(unknown.source).toBe('fallback');
    expect(unknown.confidence).toBeLessThan(0.5);

    const ambiguous = detectContractType({
      structure: structureFromText('保密协议\n本合同为采购合同，同时约定软件开发。'),
    });
    // 标题唯一命中仍是 detected，但若并列最高则 other fallback
    expect(['nda', 'other']).toContain(ambiguous.contractType);
  });
});

describe('clause splitting & element extraction', () => {
  it('splits by 第X条 and keeps numbered subclauses inside the article', () => {
    const text = [
      '测试合同',
      '第1条 总则',
      '1.1 甲方委托乙方提供服务。',
      '1.2 服务期限为一年。',
      '第2条 付款',
      '2.1 合同总价为人民币壹万元整（¥10,000）。',
    ].join('\n');
    const clauses = splitClauses(structureFromText(text));
    const article1 = clauses.find((clause) => clause.clauseNo === '第1条')!;
    const article2 = clauses.find((clause) => clause.clauseNo === '第2条')!;
    expect(article1.text).toContain('1.1 甲方委托乙方提供服务');
    expect(article1.text).toContain('1.2 服务期限为一年');
    expect(article1.text).not.toContain('第2条');
    expect(article2.text).toContain('2.1 合同总价');
    expect(clauses.map((c) => c.id)).toEqual([...clauses.map((c) => c.id)]);
  });

  it('falls back to paragraphs when no clause heading exists', () => {
    const text = '甲方：A公司\n乙方：B公司\n双方友好合作。';
    const clauses = splitClauses(structureFromText(text));
    expect(clauses.length).toBe(3);
    expect(clauses.every((clause) => clause.clauseNo === undefined)).toBe(true);
  });

  it('extracts golden-software elements with anchors/quotes', () => {
    const text = loadGoldenText('golden-software-01');
    const structure = structureFromText(text);
    const clauses = splitClauses(structure);
    const elements = extractElements(structure, null, clauses);
    expect(elements.amount?.numeric).toBe(1000000);
    expect(elements.amount?.upperCase).toContain('壹佰贰拾万元整');
    expect(elements.amount?.currency).toBe('CNY');
    expect(elements.amount?.anchor?.charStart).toBeGreaterThan(0);
    expect(elements.paymentNodes.map((node) => node.percent)).toEqual([30, 30, 30, 10]);
    expect(elements.paymentNodes.every((node) => node.anchor && node.anchor.verified)).toBe(true);
    expect(elements.paymentNodes[0]!.condition).toContain('合同签订生效');
    expect(elements.signDate).toBe('2027-02-01');
    expect(elements.effectiveDate).toBe('2027-02-01');
    expect(elements.taxRate?.value).toBe('6%');
    expect(elements.attachments.map((a) => a.name)).toEqual(
      expect.arrayContaining(['需求规格说明书', '测试用例及验收标准']),
    );
    expect(elements.contractNo).toBe('QM-SW-2027-021');
    expect(elements.jurisdiction?.text).toContain('争议');
    expect(elements.confidentiality?.term).toContain('5年');
    expect(elements.signature?.anchor).toBeDefined();

    const nda = extractElements(structureFromText(loadGoldenText('golden-nda-01')));
    expect(nda.amount).toBeUndefined();
    expect(nda.confidentiality?.term).toContain('3年');
    expect(nda.effectiveDate).toBe('2027-04-01');

    const proc = extractElements(structureFromText('第1条 价款\n合同总价为人民币壹佰万元整（¥1,200,000）。'));
    expect(proc.amount?.numeric).toBe(1200000);
    expect(parseChineseAmount('人民币壹佰万元整')).toBe(1000000);
    expect(parseChineseAmount('人民币伍拾陆万捌仟元整')).toBe(568000);
  });

  it('identifies myRole with company legalName only; aliases are blacklist not our name', () => {
    const text = [
      '甲方（委托方）：甲方公司',
      '乙方（受托方）：启明智造软件有限公司',
      '第1条 总则',
      '甲方（盖章）：甲方公司',
      '乙方（盖章）：启明智造软件有限公司',
    ].join('\n');
    const structure = structureFromText(text);
    expect(detectMyRoleFromElements(structure, { legalName: '启明智造软件有限公司' })).toBe('party_b');
    expect(detectMyRoleFromElements(structure, { legalName: '甲方公司' })).toBe('party_a');
    expect(detectMyRoleFromElements(structure, { aliases: ['启明智造软件有限公司'] })).toBeNull();
  });
});

describe('deterministic checks & findings', () => {
  it('reports amount uppercase/arabic mismatch as high locked finding (golden-software)', () => {
    const { evaluation } = evaluateText(loadGoldenText('golden-software-01'), {
      contractType: 'software',
      myRole: 'party_b',
      businessLines: ['software'],
    });
    const finding = evaluation.findings.find((item) => item.ruleId === 'pay-001');
    expect(finding).toBeDefined();
    expect(finding!.severity).toBe('high');
    expect(finding!.negotiationTier).toBe('must_hold');
    expect(finding!.source).toBe('deterministic');
    expect(finding!.reviewPointId).toMatch(/^rule:pay-001#/);
    expect(finding!.rationale).toContain('1200000');
    expect(finding!.rationale).toContain('1000000');
    expect(finding!.quote).toContain('壹佰贰拾万元整');
    expect(finding!.anchor.verified).toBe(true);
    expect(finding!.evidence.some((ev) => ev.kind === 'rule')).toBe(true);
    expect(finding!.evidence.some((ev) => ev.kind === 'contract')).toBe(true);
    // B16 proposedText/fallbackTexts from pay-001 revisions
    const pay001 = seed.rules.find((r) => r.id === 'pay-001')!;
    expect(finding!.proposedText).toBe(pay001.revisions.a);
    expect(finding!.fallbackTexts.map((fb) => fb.tier)).toEqual(['priority', 'concede']);
    expect(finding!.legalBasisStatus).toBe('not_found');
    expect(finding!.legalBasisRefs).toEqual([]);
  });

  it('reports payment percent sum 110% (golden-bim) and passes 100% (golden-software)', () => {
    const bim = evaluateText(loadGoldenText('golden-bim-01'), {
      contractType: 'bim',
      myRole: 'party_b',
      businessLines: ['bim'],
    });
    const finding = bim.evaluation.findings.find((item) => item.ruleId === 'pay-003');
    expect(finding).toBeDefined();
    expect(finding!.rationale).toContain('110%');
    expect(finding!.quote).toContain('30%');
    expect(finding!.severity).toBe('high');
    const check = bim.evaluation.checks.find((item) => item.ruleId === 'pay-003' && item.status === 'fail');
    expect(check?.details.sum).toBe(110);
    expect(check?.checkPointId).toBe('pay-003-cp2');

    const soft = evaluateText(loadGoldenText('golden-software-01'), {
      contractType: 'software',
      myRole: 'party_b',
      businessLines: ['software'],
    });
    const pay003Fail = soft.evaluation.findings.find((item) => item.ruleId === 'pay-003');
    expect(pay003Fail).toBeUndefined();
    const pay003Check = soft.evaluation.checks.find(
      (item) => item.ruleId === 'pay-003' && item.checkPointId === 'pay-003-cp2',
    );
    expect(pay003Check?.status).toBe('pass');
    expect(pay003Check?.details.sum).toBe(100);
  });

  it('reports date order conflicts (golden-procurement: sign>effective and delivery>acceptance)', async () => {
    const parsed = await parseDocument(join(FIXTURES_ROOT, 'golden/golden-procurement-01/contract.docx'));
    const structure = structureFromText(parsed.text);
    const effective = resolveFor('procurement', 'party_a', ['procurement']);
    const evaluation = evaluateContract({
      structure,
      effectiveRules: effective,
      input: { contractType: 'procurement', myRole: 'party_a', businessLines: ['procurement'] },
    });
    const dateFindings = evaluation.findings.filter(
      (item) => item.ruleId === 'delivery-001' && item.checkPointId === 'delivery-001-cp2',
    );
    expect(dateFindings.length).toBeGreaterThanOrEqual(2);
    expect(dateFindings.some((item) => item.rationale.includes('签订日期') && item.rationale.includes('生效日期'))).toBe(true);
    expect(dateFindings.some((item) => item.rationale.includes('交付日期') && item.rationale.includes('验收日期'))).toBe(true);
    expect(dateFindings.some((item) => /sign_date|effective_date|delivery_date|acceptance_date/.test(item.rationale))).toBe(false);
    for (const finding of dateFindings) {
      expect(finding.severity).toBe('high');
      expect(finding.anchor.verified).toBe(true);
      expect(structure.text.slice(finding.anchor.charStart, finding.anchor.charEnd)).toBe(finding.quote);
    }
  });

  it('reports party name inconsistency & alias blacklist (golden-subcontract + company aliases)', () => {
    const sub = evaluateText(loadGoldenText('golden-subcontract-01'), {
      contractType: 'subcontract',
      myRole: 'party_b',
    });
    const finding = sub.evaluation.findings.find((item) => item.ruleId === 'gen-002');
    expect(finding).toBeDefined();
    expect(finding!.rationale).toMatch(/华筑数字工程/);
    expect(finding!.quote).toContain('华筑数字工程');

    const aliasText = [
      '第1条 主体',
      '甲方：甲方有限公司',
      '乙方：华筑数字工程',
      '第2条 总则',
      '双方友好合作。',
    ].join('\n');
    const aliasEval = evaluateText(aliasText, {
      contractType: 'other',
      myRole: 'party_b',
      company: { legalName: '华筑数字工程有限公司', aliases: ['华筑数字工程'] },
    });
    const aliasFinding = aliasEval.evaluation.findings.find((item) => item.ruleId === 'gen-002');
    expect(aliasFinding).toBeDefined();
    expect(aliasFinding!.rationale).toMatch(/别名|简称|全称/);
    // myRole 识别只用 legalName：该合同没有全称 -> null -> fallback 调用方默认
    expect(detectMyRoleFromElements(aliasEval.structure, {
      legalName: '华筑数字工程有限公司',
      aliases: ['华筑数字工程'],
    })).toBeNull();
  });

  it('reports prohibited wording (另行协商 / 甲方满意) and passes negative contract', () => {
    const nda = evaluateText(loadGoldenText('golden-nda-01'), {
      contractType: 'nda',
      myRole: 'party_b',
    });
    const ndaFinding = nda.evaluation.findings.find(
      (item) => item.ruleId === 'change-002' && item.rationale.includes('另行协商'),
    );
    expect(ndaFinding).toBeDefined();
    expect(ndaFinding!.quote).toContain('另行协商');
    expect(ndaFinding!.rationale).toContain('另行协商');
    expect(nda.evaluation.checks.find((c) => c.ruleId === 'change-002' && c.checkPointId === 'change-002-cp2')?.status).toBe('fail');

    const soft = evaluateText(loadGoldenText('golden-software-01'), {
      contractType: 'software',
      myRole: 'party_b',
      businessLines: ['software'],
    });
    const wordingFinding = soft.evaluation.findings.find((item) => item.ruleId === 'delivery-002');
    expect(wordingFinding).toBeDefined();
    expect(wordingFinding!.quote).toContain('甲方满意');

    const clean = evaluateText('第1条 总则\n双方根据平等原则友好合作。\n甲方（盖章）：A\n乙方（盖章）：B', {
      contractType: 'other',
      myRole: 'party_b',
    });
    expect(clean.evaluation.findings.filter((item) => item.rationale.includes('禁用/高风险措辞'))).toEqual([]);
  });

  it('clause.presence reports missing topic as unlocated (never signature line); passes when present', () => {
    const missingText = '第1条 总则\n本合同双方友好协商。\n甲方（盖章）：某公司';
    const missing = evaluateText(missingText, { contractType: 'other', myRole: 'party_b' });
    const finding = missing.evaluation.findings.find((item) => item.ruleId === 'party-003');
    expect(finding).toBeDefined();
    // 缺失条款不得把签署行当原文证据：统一 unlocated。
    expect(finding!.quote).toBe('');
    expect(finding!.quote).not.toMatch(/甲方（盖章）|乙方（盖章）|授权代表（签字）|签署日期/);
    expect(finding!.anchor.verified).toBe(false);
    expect(finding!.anchor.charStart).toBe(0);
    expect(finding!.anchor.charEnd).toBe(0);
    expect(finding!.unlocated).toBe(true);
    expect(finding!.details?.anchorStatus).toBe('unlocated');
    expect(finding!.rationale).toContain('缺失条款主题');
    // 用户可见 rationale 不得泄露内部 snake_case topic key（check details 保留供引擎排查）
    expect(finding!.rationale).not.toMatch(/[a-z][a-z0-9]*(?:_[a-z0-9]+)+/);
    expect(finding!.rationale).toContain('缺失条款主题「合同名称、合同编号、签订日期、签订地点中任一缺失或明显错误」');
    const presenceCheck = missing.evaluation.checks.find((c) => c.ruleId === 'party-003' && c.checkPointId === 'party-003-cp1');
    expect(presenceCheck?.details.topic).toBe('contract_identification');

    const presentText = '第1条 总则\n合同编号：HT-001 签订日期：2027年1月1日 签订地点：北京\n甲方（盖章）：某公司';
    const present = evaluateText(presentText, { contractType: 'other', myRole: 'party_b' });
    expect(present.evaluation.findings.find((item) => item.ruleId === 'party-003')).toBeUndefined();
  });

  it('rate.threshold without configured threshold only flags missing/obviously unreasonable, never invents a ratio', () => {
    const noPenalty = evaluateText('第1条 总则\n双方友好合作。\n甲方（盖章）：A', {
      contractType: 'other',
      myRole: 'party_b',
    });
    const missingCheck = noPenalty.evaluation.checks.find(
      (item) => item.ruleId === 'breach-001' && item.checkPointId === 'breach-001-cp1',
    );
    expect(missingCheck?.status).toBe('fail');
    expect(missingCheck?.details.reason).toBe('missing_penalty');
    expect(JSON.stringify(missingCheck?.details)).not.toMatch(/threshold\":\s*[0-9]/);

    const unreasonable = evaluateText('第1条 违约责任\n甲方逾期付款的，不承担逾期利息或违约金。', {
      contractType: 'other',
      myRole: 'party_b',
    });
    const obviousCheck = unreasonable.evaluation.checks.find(
      (item) => item.ruleId === 'breach-001' && item.checkPointId === 'breach-001-cp1',
    );
    expect(obviousCheck?.status).toBe('fail');
    expect(obviousCheck?.details.reason).toBe('obvious_unreasonable');

    const normalRate = evaluateText('第1条 违约责任\n乙方逾期交付的，每逾期一日按合同总价的万分之三支付违约金。', {
      contractType: 'other',
      myRole: 'party_b',
    });
    const passCheck = normalRate.evaluation.checks.find(
      (item) => item.ruleId === 'breach-001' && item.checkPointId === 'breach-001-cp1',
    );
    expect(passCheck?.status).toBe('pass');
    expect(normalRate.evaluation.findings.find((item) => item.ruleId === 'breach-001')).toBeUndefined();
  });

  it('stance switch produces different effective rule sets and deterministic findings', () => {
    const text = '第1条 服务范围\n乙方应按甲方要求提供全部配合服务。\n甲方（盖章）：A\n乙方（盖章）：B';
    const partyA = evaluateText(text, { contractType: 'other', myRole: 'party_a' });
    const partyB = evaluateText(text, { contractType: 'other', myRole: 'party_b' });
    expect(partyA.effective.rules.map((r) => r.id)).not.toEqual(partyB.effective.rules.map((r) => r.id));
    expect(partyA.evaluation.findings.some((item) => item.ruleId === 'scope-003')).toBe(false);
    expect(partyB.evaluation.findings.some((item) => item.ruleId === 'scope-003')).toBe(true);
  });

  it('changing contractType reassembles rules (software special excluded for other)', () => {
    const soft = resolveFor('software', 'party_b', ['software']);
    const other = resolveFor('other', 'party_b', ['software']);
    expect(soft.rules.some((rule) => rule.id === 'software-001')).toBe(true);
    expect(other.rules.some((rule) => rule.id === 'software-001')).toBe(false);
  });

  it('is deterministic byte-for-byte across runs; no-checker checkpoints do not error', () => {
    const text = loadGoldenText('golden-bim-01');
    const structure = structureFromText(text);
    const effective = resolveFor('bim', 'party_b', ['bim']);
    const input = { contractType: 'bim' as const, myRole: 'party_b' as const, businessLines: ['bim' as const] };
    const first = evaluateContract({ structure, effectiveRules: effective, input });
    const second = evaluateContract({ structure, effectiveRules: effective, input });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.stats.clauseCount).toBe(first.clauses.length);
    expect(first.stats.elementFieldCount).toBeGreaterThan(0);
    expect(first.clauses.length).toBeGreaterThan(5);
    // 无 checker 的检查点（多数 seed checkpoint 无 checker）不产生 error
    expect(first.checks.every((check) => !('error' in check.details))).toBe(true);
  });
});
