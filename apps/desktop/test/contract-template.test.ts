import { describe, expect, it } from 'vitest';
import { loadSeed } from '../shared/contract-review/seed/load.js';
import { resolveEffectiveRules } from '../shared/contract-review/rules/resolve.js';
import { evaluateContract } from '../shared/contract-review/engine/evaluate.js';
import { normalizeTemplateText } from '../shared/contract-review/template/model.js';
import { parseTemplateWire } from '../shared/contract-review/config/platform-adapter.js';
import { runTemplateCheck } from '../shared/contract-review/template/check.js';
import type { NormalizedReviewRule } from '../shared/contract-review/types-config.js';
import {
  loadGoldenTemplate,
  loadGoldenText,
  loadTemplateFixture,
  readFixtureJson,
  structureFromText,
  templateModelFromWire,
  type WireTemplate,
} from './contract-fixture-helpers.js';

const seed = loadSeed();

function baseRules(contractType: any = 'other', myRole: any = 'party_b', businessLines: any[] = []) {
  return resolveEffectiveRules(seed, null, { contractType, myRole, businessLines });
}

function customTemplate(wire: Partial<WireTemplate> = {}) {
  return templateModelFromWire({
    template_id: 'tpl_test',
    template_access: 'ok',
    version: '2026.12',
    comparison_enabled: true,
    document_name: '2026 版测试模板.docx',
    clauses: [
      { clause_no: 1, text: '1.1 甲方应按本合同约定支付服务费用。', locked: true, fillable: false, fillable_fields: [] },
      { clause_no: 2, text: '2.1 付款期限为____个工作日。', locked: true, fillable: true, fillable_fields: ['payment_days'] },
    ],
    locked_clauses: [
      { clause_no: 1, title: '付款', excerpt: '甲方应按本合同约定支付服务费用' },
      { clause_no: 2, title: '期限', excerpt: '付款期限为____个工作日' },
    ],
    fillable_fields: [
      { key: 'payment_days', label: '付款期限', clause_no: 2, group: '付款', required: true },
    ],
    ...wire,
  });
}

function check(text: string, template: any, rules: any = baseRules(), templateProvided = true) {
  const structure = structureFromText(text);
  const outcome = runTemplateCheck({
    structure,
    template: templateProvided ? template : undefined,
    effectiveRules: rules,
  });
  return { structure, outcome };
}

describe('template text normalization', () => {
  it('normalizes NFKC/whitespace/punctuation and case while keeping % and currency', () => {
    const a = '合同总价为人民币（含税）￥１，０００，０００元，税率 6％。';
    const b = '合同总价为人民币(含税)¥1,000,000元,税率6%';
    expect(normalizeTemplateText(a)).toBe(normalizeTemplateText(b));
    expect(normalizeTemplateText(a)).toContain('¥');
    expect(normalizeTemplateText(a)).toContain('6%');
    expect(normalizeTemplateText('IFC Model')).toBe(normalizeTemplateText('ifc   model'));
  });
});

describe('template state machine (B2 priority)', () => {
  it('no_template -> skipped/no_template, no findings/pass', () => {
    const { outcome } = check('第1条 总则', undefined, baseRules(), false);
    expect(outcome.summary.status).toBe('skipped');
    expect(outcome.summary.reason).toBe('no_template');
    expect(outcome.summary.templateAccess).toBe('none');
    expect(outcome.summary.template).toBeNull();
    expect(outcome.summary.comparisonEnabled).toBe(false);
    expect(outcome.findings).toEqual([]);
    expect(outcome.diagnostics.templateChecksSkipped).toBe(true);
    expect(outcome.diagnostics.templateCheckSkipReason).toBe('no_template');
  });

  it('forbidden/missing -> unavailable with restricted summary only templateId + counts', () => {
    for (const fixture of ['template-forbidden', 'template-missing']) {
      const model = loadTemplateFixture(fixture);
      const { outcome } = check('第1条 总则', model);
      expect(outcome.summary.status).toBe('unavailable');
      expect(outcome.summary.reason).toBe(fixture === 'template-forbidden' ? 'template_forbidden' : 'template_missing');
      expect(outcome.summary.template).toEqual({ templateId: model.templateId });
      expect(JSON.stringify(outcome.summary)).not.toContain('2026 版');
      expect(JSON.stringify(outcome.summary)).not.toContain('"version"');
      expect(JSON.stringify(outcome.summary)).not.toContain('documentName');
      expect(outcome.summary.lockedClauseCount).toBe(2);
      expect(outcome.summary.fillableFieldCount).toBe(2);
      expect(outcome.findings).toEqual([]);
      expect(outcome.diagnostics.templateChecksSkipped).toBe(true);
    }
    const missingCounts = loadTemplateFixture('template-forbidden-missing-counts');
    const { outcome } = check('第1条 总则', missingCounts);
    expect(outcome.summary.status).toBe('unavailable');
    expect(outcome.summary.lockedClauseCount).toBe(0);
    expect(outcome.summary.fillableFieldCount).toBe(0);
  });

  it('disabled fixture -> skipped/comparison_disabled, all checks off, no pass', () => {
    const model = loadTemplateFixture('template-disabled');
    const { outcome } = check('第1条 总则', model);
    expect(outcome.summary.status).toBe('skipped');
    expect(outcome.summary.reason).toBe('comparison_disabled');
    expect(outcome.summary.comparisonEnabled).toBe(false);
    expect(outcome.summary.usesCurrentTemplate.verdict).toBe('unknown');
    expect(outcome.findings).toEqual([]);
    expect(outcome.checks).toEqual([]);
    expect(outcome.diagnostics.templateChecksSkipped).toBe(true);
  });

  it('missing/invalid comparison_enabled -> template_invalid (not coercion to false / not comparison_disabled)', () => {
    const model = loadTemplateFixture('template-invalid-missing-comparison-enabled');
    expect(model.comparisonEnabled).toBeNull();
    const { outcome } = check('第1条 总则', model);
    expect(outcome.summary.status).toBe('skipped');
    expect(outcome.summary.reason).toBe('template_invalid');
    expect(outcome.summary.reason).not.toBe('comparison_disabled');
    expect(outcome.findings).toEqual([]);
    expect(outcome.checks).toEqual([]);

    const missingVersion = loadTemplateFixture('template-invalid-missing-version');
    const r2 = check('第1条 总则', missingVersion).outcome;
    expect(r2.summary.status).toBe('skipped');
    expect(r2.summary.reason).toBe('template_invalid');
  });

  it('clauses missing/empty -> clauses_invalid, no crash/no false pass', () => {
    const model = loadTemplateFixture('template-ok-clauses-missing');
    const { outcome } = check('第1条 总则', model);
    expect(outcome.summary.status).toBe('skipped');
    expect(outcome.summary.reason).toBe('clauses_invalid');
    expect(outcome.findings).toEqual([]);
    expect(outcome.diagnostics.templateChecksSkipped).toBe(true);
  });

  it('B4: ok 异常结构（缺 locked_clauses/fillable_fields、字符串代数组、clause 缺必填字段）经 adapter → skipped/clauses_invalid，绝不 evaluated/报通过', () => {
    const base = (readFixtureJson<{ payload: WireTemplate }>('config/template-ok.json')).payload;
    const cases: Array<[string, (p: any) => void]> = [
      ['missing locked_clauses', (p) => { delete p.locked_clauses; }],
      ['missing fillable_fields', (p) => { delete p.fillable_fields; }],
      ['locked_clauses string', (p) => { p.locked_clauses = 'oops'; }],
      ['clause missing locked', (p) => { delete p.clauses[0].locked; }],
      ['clause missing fillable', (p) => { delete p.clauses[0].fillable; }],
      ['clause missing fillable_fields', (p) => { delete p.clauses[0].fillable_fields; }],
      ['clause fillable_fields string', (p) => { p.clauses[0].fillable_fields = 'party_a_name'; }],
    ];
    for (const [name, mutate] of cases) {
      const payload = structuredClone(base);
      mutate(payload);
      const { template, diagnostics } = parseTemplateWire(payload);
      expect(template, name).not.toBeNull();
      expect(diagnostics.some((d) => d.code === 'template_clauses_invalid'), name).toBe(true);
      const { outcome } = check('第1条 甲方、乙方的全称、统一社会信用代码、住所与法定代表人。\n第3条 合同总价为人民币（含税）1000000元，税率 6%，增值税专用发票。', template);
      expect(outcome.summary.status, name).toBe('skipped');
      expect(outcome.summary.reason, name).toBe('clauses_invalid');
      expect(outcome.findings, name).toEqual([]);
      expect(outcome.summary.usesCurrentTemplate.verdict, name).toBe('unknown');
      expect(outcome.diagnostics.templateChecksSkipped, name).toBe(true);
    }
  });

  it('gen-001 binding missing / match_text mismatch -> rule_missing (no fabricated severity)', () => {
    const seedGen = seed.rules.find((r) => r.id === 'gen-001')!;
    const rewritten: NormalizedReviewRule = {
      id: 'gen-001',
      category: seedGen.category,
      title: seedGen.title,
      severity: seedGen.severity,
      enabled: true,
      checkpoints: seedGen.checkpoints.map((text) => `${text}（企业改写）`),
      tiers: ['must_hold', 'priority', 'concede'],
      defaultTier: seedGen.defaultTier,
      revisions: { ...seedGen.revisions },
      basis: seedGen.basis,
    };
    const rules = resolveEffectiveRules(seed, { reviewRules: [rewritten] }, {
      contractType: 'other',
      myRole: 'party_b',
      businessLines: [],
    });
    const { outcome } = check('第1条 总则', customTemplate(), rules);
    expect(outcome.summary.status).toBe('skipped');
    expect(outcome.summary.reason).toBe('rule_missing');
    expect(outcome.findings).toEqual([]);
    expect(outcome.diagnostics.templateChecksSkipped).toBe(true);
  });
});

describe('template.lock-changed', () => {
  it('passes exact match and format-only differences (spaces/newlines/fullwidth punctuation)', () => {
    const exact = check('第1条 付款\n1.1 甲方应按本合同约定支付服务费用。\n第2条 期限\n2.1 付款期限为30个工作日。', customTemplate());
    expect(exact.outcome.summary.status).toBe('evaluated');
    expect(exact.outcome.summary.locked).toEqual({ total: 2, passed: 2, changed: 0, missing: 0 });
    expect(exact.outcome.findings.filter((f) => f.checkPointId === 'cp-template-lock-changed')).toEqual([]);

    const formatted = check(
      '第1条 付款\n１.１  甲方应按本合同约定， （支付服务费用） \n第2条 期限\n2.1 付款期限为30个工作日。',
      customTemplate(),
    );
    expect(formatted.outcome.summary.locked.changed).toBe(0);
    expect(formatted.outcome.findings.filter((f) => f.checkPointId === 'cp-template-lock-changed')).toEqual([]);
  });

  it('reports changed locked clause with real anchor and missing locked clause as unlocated; placeholder filled is not changed', () => {
    const changed = check('第1条 付款\n1.1 甲方可拒绝支付服务费用。\n第2条 期限\n2.1 付款期限为30个工作日。', customTemplate());
    const changedFinding = changed.outcome.findings.find((f) => f.checkPointId === 'cp-template-lock-changed');
    expect(changedFinding).toBeDefined();
    expect(changedFinding!.rationale).toContain('被修改');
    expect(changed.outcome.summary.locked.changed).toBe(1);
    expect(changedFinding!.quote).toContain('甲方可拒绝支付服务费用');
    expect(changed.structure.text.slice(changedFinding!.anchor.charStart, changedFinding!.anchor.charEnd)).toBe(changedFinding!.quote);

    const missing = check('第2条 期限\n2.1 付款期限为30个工作日。', customTemplate());
    const missingFinding = missing.outcome.findings.find((f) => f.checkPointId === 'cp-template-lock-changed');
    expect(missingFinding).toBeDefined();
    expect(missingFinding!.rationale).toContain('缺失');
    expect(missing.outcome.summary.locked.missing).toBe(1);
    // 缺失类 finding 不得以签署区/文末行作为原文证据：走 unlocated。
    expect(missingFinding!.quote).toBe('');
    expect(missingFinding!.anchor.verified).toBe(false);
    expect(missingFinding!.details?.anchorStatus).toBe('unlocated');
    expect(missing.structure.text.slice(missingFinding!.anchor.charStart, missingFinding!.anchor.charEnd)).toBe('');
  });
});

describe('template.fillable-missing', () => {
  it('reports blank fillable placeholder, passes filled, respects required:false optional', () => {
    const blank = check('第1条 付款\n1.1 甲方应按本合同约定支付服务费用。\n第2条 期限\n2.1 付款期限为____个工作日。', customTemplate());
    const finding = blank.outcome.findings.find((f) => f.checkPointId === 'cp-template-fillable-missing');
    expect(finding).toBeDefined();
    expect(finding!.rationale).toContain('付款期限');
    expect(finding!.quote).toContain('____');
    expect(blank.outcome.summary.fillable).toEqual({ total: 1, filled: 0, missing: 1, optionalMissing: 0, unresolved: 0 });

    const filled = check('第1条 付款\n1.1 甲方应按本合同约定支付服务费用。\n第2条 期限\n2.1 付款期限为30个工作日。', customTemplate());
    expect(filled.outcome.findings.filter((f) => f.checkPointId === 'cp-template-fillable-missing')).toEqual([]);
    expect(filled.outcome.summary.fillable).toEqual({ total: 1, filled: 1, missing: 0, optionalMissing: 0, unresolved: 0 });

    const optionalTemplate = customTemplate({
      fillable_fields: [
        { key: 'payment_days', label: '付款期限', clause_no: 2, required: true },
        { key: 'remark', label: '备注', clause_no: 2, required: false },
      ],
    });
    const optional = check('第1条 付款\n1.1 甲方应按本合同约定支付服务费用。\n第2条 期限\n2.1 付款期限为10个工作日，备注：____。', optionalTemplate);
    expect(optional.outcome.findings.filter((f) => f.checkPointId === 'cp-template-fillable-missing')).toEqual([]);
    expect(optional.outcome.summary.fillable.optionalMissing).toBe(1);
    expect(optional.outcome.summary.fillable.missing).toBe(0);
  });

  it('reports missing clause for fillable field', () => {
    const missingClause = check('第1条 付款\n1.1 甲方应按本合同约定支付服务费用。', customTemplate());
    const finding = missingClause.outcome.findings.find((f) => f.checkPointId === 'cp-template-fillable-missing');
    expect(finding).toBeDefined();
    expect(finding!.rationale).toContain('缺少对应条款');
    expect(missingClause.outcome.summary.fillable.missing).toBe(1);
  });

  it('clause_no=0 unbound: unique blank fails, unique filled passes, ambiguous/unlocatable is unresolved (no guess)', () => {
    const template = customTemplate({
      clauses: [
        { clause_no: 1, text: '1.1 甲方应按本合同约定支付服务费用。', locked: true, fillable: false, fillable_fields: [] },
      ],
      locked_clauses: [{ clause_no: 1, title: '付款' }],
      fillable_fields: [
        { key: 'retention', label: '质保金比例', clause_no: 0, required: true },
      ],
    });
    const blank = check('第1条 付款\n1.1 甲方应按本合同约定支付服务费用。\n质保金比例：____', template);
    expect(blank.outcome.findings.some((f) => f.checkPointId === 'cp-template-fillable-missing')).toBe(true);
    expect(blank.outcome.summary.fillable.unresolved).toBe(0);
    expect(blank.outcome.summary.fillable.missing).toBe(1);

    const filled = check('第1条 付款\n1.1 甲方应按本合同约定支付服务费用。\n质保金比例：5%', template);
    expect(filled.outcome.findings.filter((f) => f.checkPointId === 'cp-template-fillable-missing')).toEqual([]);
    expect(filled.outcome.summary.fillable.filled).toBe(1);

    const ambiguous = check('质保金比例：5%\n第1条 付款\n1.1 甲方应按本合同约定支付服务费用。\n质保金比例：____', template);
    expect(ambiguous.outcome.findings.filter((f) => f.checkPointId === 'cp-template-fillable-missing')).toEqual([]);
    expect(ambiguous.outcome.summary.fillable.unresolved).toBe(1);
    expect(ambiguous.outcome.diagnostics.unboundFillableUnresolved).toBe(1);

    const unlocatable = check('第1条 付款\n1.1 甲方应按本合同约定支付服务费用。', template);
    expect(unlocatable.outcome.findings.filter((f) => f.checkPointId === 'cp-template-fillable-missing')).toEqual([]);
    expect(unlocatable.outcome.summary.fillable.unresolved).toBe(1);
    expect(unlocatable.outcome.diagnostics.unboundFillableUnresolved).toBe(1);
  });
});

describe('template.mismatch', () => {
  it('declared template name/version mismatch -> declared_mismatch finding', () => {
    const text = [
      '第1条 合同文本与模板',
      '1.1 本合同采用2025.06版《旧版测试模板》订立，模板名称为“旧版测试模板.docx”，模板版本：2025.06。',
      '1.2 甲方应按本合同约定支付服务费用。',
      '第2条 期限',
      '2.1 付款期限为30个工作日。',
    ].join('\n');
    const { outcome } = check(text, customTemplate());
    expect(outcome.summary.usesCurrentTemplate.verdict).toBe('no');
    expect(outcome.summary.usesCurrentTemplate.reason).toBe('declared_mismatch');
    expect(outcome.summary.usesCurrentTemplate.declaredVersion).toBe('2025.06');
    const finding = outcome.findings.find((f) => f.checkPointId === 'cp-template-mismatch');
    expect(finding).toBeDefined();
    expect(finding!.rationale).toContain('不一致');
    expect(finding!.quote).toContain('旧版测试模板');
  });

  it('declared match but coverage below threshold -> coverage_low; min_clauses gate -> unknown/no finding', () => {
    const declarationLine = '1.1 本合同采用《2026 版测试模板》2026.12版订立，模板名称为“2026 版测试模板.docx”，模板版本：2026.12。';
    const lowCoverageTemplate = customTemplate({
      clauses: [
        { clause_no: 1, text: declarationLine, locked: false, fillable: false, fillable_fields: [] },
        { clause_no: 2, text: '2.1 付款期限为10个工作日。', locked: false, fillable: false, fillable_fields: [] },
        { clause_no: 3, text: '3.1 逾期付款应按日支付违约金。', locked: false, fillable: false, fillable_fields: [] },
      ],
      locked_clauses: [],
      fillable_fields: [],
    });
    const text = ['第1条 模板声明', declarationLine].join('\n');
    const { outcome } = check(text, lowCoverageTemplate);
    expect(outcome.summary.usesCurrentTemplate.verdict).toBe('no');
    expect(outcome.summary.usesCurrentTemplate.reason).toBe('coverage_low');
    expect(outcome.summary.usesCurrentTemplate.coverage).toBeCloseTo(1 / 3, 3);
    const finding = outcome.findings.find((f) => f.checkPointId === 'cp-template-mismatch');
    expect(finding).toBeDefined();
    expect(finding!.rationale).toContain('覆盖率');

    const twoClauseTemplate = customTemplate({
      clauses: [
        { clause_no: 1, text: declarationLine, locked: false, fillable: false, fillable_fields: [] },
        { clause_no: 2, text: '2.1 付款期限为10个工作日。', locked: false, fillable: false, fillable_fields: [] },
      ],
      locked_clauses: [],
      fillable_fields: [],
    });
    const belowMin = check(
      ['第1条 模板声明', declarationLine].join('\n'),
      twoClauseTemplate,
    );
    expect(belowMin.outcome.summary.usesCurrentTemplate.verdict).toBe('unknown');
    expect(belowMin.outcome.summary.usesCurrentTemplate.reason).toBe('n/a');
    expect(belowMin.outcome.findings.filter((f) => f.checkPointId === 'cp-template-mismatch')).toEqual([]);
  });

  it('declared match with adequate coverage -> verdict yes, no finding; no declaration -> unknown/no_declaration no finding', () => {
    const declarationLine = '1.1 本合同采用《2026 版测试模板》2026.12版订立，模板名称为“2026 版测试模板.docx”，模板版本：2026.12。';
    const matchedTemplate = customTemplate({
      clauses: [
        { clause_no: 1, text: declarationLine, locked: false, fillable: false, fillable_fields: [] },
        { clause_no: 2, text: '2.1 甲方应按本合同约定支付服务费用。', locked: false, fillable: false, fillable_fields: [] },
        { clause_no: 3, text: '3.1 付款期限为30个工作日。', locked: false, fillable: false, fillable_fields: [] },
      ],
      locked_clauses: [],
      fillable_fields: [],
    });
    const declaredText = [
      '第1条 模板声明',
      declarationLine,
      '第2条 付款',
      '2.1 甲方应按本合同约定支付服务费用。',
      '第3条 期限',
      '3.1 付款期限为30个工作日。',
    ].join('\n');
    const matched = check(declaredText, matchedTemplate);
    expect(matched.outcome.summary.usesCurrentTemplate.verdict).toBe('yes');
    expect(matched.outcome.summary.usesCurrentTemplate.reason).toBe('declared_match');
    expect(matched.outcome.findings.filter((f) => f.checkPointId === 'cp-template-mismatch')).toEqual([]);

    const noDecl = check('第1条 付款\n1.1 甲方应按本合同约定支付服务费用。\n第2条 期限\n2.1 付款期限为30个工作日。', customTemplate());
    expect(noDecl.outcome.summary.usesCurrentTemplate.verdict).toBe('unknown');
    expect(noDecl.outcome.summary.usesCurrentTemplate.reason).toBe('no_declaration');
    expect(noDecl.outcome.findings.filter((f) => f.checkPointId === 'cp-template-mismatch')).toEqual([]);
  });
});

describe('template synthetic findings bound to gen-001 & golden smoke', () => {
  it('finding locks gen-001 severity/tier/proposedText/fallback and evidence rule+contract', () => {
    const { outcome } = check('第1条 付款\n1.1 甲方可拒绝支付服务费用。\n第2条 期限\n2.1 付款期限为____个工作日。', customTemplate());
    expect(outcome.summary.status).toBe('evaluated');
    expect(outcome.findings.length).toBeGreaterThanOrEqual(2);
    const gen001 = seed.rules.find((r) => r.id === 'gen-001')!;
    for (const finding of outcome.findings) {
      expect(finding.ruleId).toBe('gen-001');
      expect(finding.category).toBe('general');
      expect(finding.severity).toBe(gen001.severity);
      expect(finding.negotiationTier).toBe(gen001.defaultTier);
      expect(finding.reviewPointId).toMatch(/^rule:gen-001#cp-template-/);
      expect(finding.proposedText).toBe(gen001.revisions.a);
      expect(finding.fallbackTexts.map((fb) => fb.tier)).toEqual(['priority', 'concede']);
      expect(finding.source).toBe('deterministic');
      expect(finding.legalConfirmDefault).toBe(true);
      expect(finding.needsConfirm).toBe(false);
      expect(finding.escalation.required).toBe(false);
      expect(finding.evidence.some((ev) => ev.kind === 'rule' && ev.ruleId === 'gen-001')).toBe(true);
      expect(finding.evidence.some((ev) => ev.kind === 'contract')).toBe(true);
    }
    expect(outcome.findings.map((f) => f.checkPointId)).toEqual(
      expect.arrayContaining(['cp-template-lock-changed', 'cp-template-fillable-missing']),
    );
  });

  it('golden smoke: BIM lock-changed; NDA declared mismatch; software declares match but flags blank fillable', () => {
    const bim = check(
      loadGoldenText('golden-bim-01'),
      loadGoldenTemplate('golden-bim-01'),
      baseRules('bim', 'party_b', ['bim']),
    );
    expect(bim.outcome.summary.status).toBe('evaluated');
    expect(bim.outcome.summary.locked.changed).toBeGreaterThanOrEqual(1);
    expect(bim.outcome.findings.some((f) => f.checkPointId === 'cp-template-lock-changed')).toBe(true);
    expect(bim.outcome.summary.usesCurrentTemplate.verdict).toBe('yes');

    const nda = check(
      loadGoldenText('golden-nda-01'),
      loadGoldenTemplate('golden-nda-01'),
      baseRules('nda', 'party_b', []),
    );
    expect(nda.outcome.summary.status).toBe('evaluated');
    const mismatchFinding = nda.outcome.findings.find((f) => f.checkPointId === 'cp-template-mismatch');
    expect(mismatchFinding).toBeDefined();
    expect(mismatchFinding!.rationale).toContain('2025.06');
    expect(nda.outcome.summary.usesCurrentTemplate.reason).toBe('declared_mismatch');

    const soft = check(
      loadGoldenText('golden-software-01'),
      loadGoldenTemplate('golden-software-01'),
      baseRules('software', 'party_b', ['software']),
    );
    expect(soft.outcome.summary.status).toBe('evaluated');
    expect(soft.outcome.summary.locked.changed).toBe(0);
    expect(soft.outcome.summary.locked.missing).toBe(0);
    expect(soft.outcome.summary.fillable.missing).toBe(1);
    expect(soft.outcome.summary.fillable.filled).toBe(0);
    expect(soft.outcome.summary.usesCurrentTemplate.verdict).toBe('yes');
    expect(soft.outcome.findings.map((f) => f.checkPointId)).toEqual(['cp-template-fillable-missing']);
  });

  it('evaluateContract(template) includes template findings + templateCheck summary', () => {
    const structure = structureFromText('第1条 付款\n1.1 甲方可拒绝支付服务费用。\n第2条 期限\n2.1 付款期限为____个工作日。');
    const rules = baseRules();
    const evaluation = evaluateContract({
      structure,
      effectiveRules: rules,
      input: { contractType: 'other', myRole: 'party_b', businessLines: [] },
      template: customTemplate(),
    });
    expect(evaluation.templateCheck?.status).toBe('evaluated');
    expect(evaluation.templateDiagnostics?.templateChecksSkipped).toBe(false);
    expect(evaluation.findings.some((f) => f.ruleId === 'gen-001')).toBe(true);
    expect(evaluation.checks.some((c) => c.ruleId === 'gen-001')).toBe(true);
  });
});
