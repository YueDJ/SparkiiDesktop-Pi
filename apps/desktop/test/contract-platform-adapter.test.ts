import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ContractConfigValidationError,
  adaptContractConfig,
  buildConfigSummary,
  createBuiltinConfig,
  isNormalizedContractConfig,
  parseTemplateWire,
} from '../shared/contract-review/config/platform-adapter.js';

const FIXTURE_DIR = join(__dirname, 'fixtures', 'contract-review', 'config');

function readFixture(name: string): any {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), 'utf8'));
}

function publishedData(): any {
  return structuredClone(readFixture('config-published-v3-ok').response.body.data);
}

function templateFixture(name: string): any {
  return structuredClone(readFixture(name).payload);
}

function withTemplate(payload: any): any {
  const data = publishedData();
  data.templates = [payload];
  return data;
}

describe('contract platform adapter (wire → NormalizedContractConfig)', () => {
  it('maps published v3 fixture to camelCase domain/config shape', () => {
    const data = publishedData();
    const config = adaptContractConfig(data);
    expect(config.configVersion).toBe(3);
    expect(config.updatedAt).toBe('2026-12-22T16:40:12+08:00');
    expect(config.publishedAt).toBe('2026-12-22T16:40:12+08:00');
    expect(config.publishedBy).toEqual({ id: 'u_li_jing', displayName: '李静' });
    expect(config.company.legalName).toBe('辰普森（上海）数字科技有限公司');
    expect(config.company.aliases).toEqual(['辰普森', '辰普森科技']);
    expect(config.company.unifiedSocialCreditCode).toBe('91310115MA1K4C8X2Q');
    expect(config.role.defaultOurRole).toBe('party_b');
    expect(config.role.negotiationScale).toBe('balanced');
    expect(config.role.escalationTargets).toEqual([{ department: '法务', name: '李静' }]);
    expect(config.businessLines).toEqual(['bim', 'software', 'procurement']);
    expect(config.checklistName).toBe('辰普森标准清单 v3');
    expect(config.templates).toHaveLength(1);
    const template = config.templates[0];
    expect(template.templateId).toBe('tpl_2026_software_dev');
    expect(template.templateAccess).toBe('ok');
    expect(template.comparisonEnabled).toBe(true);
    expect(template.version).toBe('2026.12');
    expect(template.documentName).toBe('2026 版软件委托开发合同模板.docx');
    expect(template.lockedClauseCount).toBe(2);
    expect(template.fillableFieldCount).toBe(2);
    expect(template.clauses.map((c) => c.clauseNo)).toEqual([1, 3]);
    expect(template.clauses[0].fillableFields).toEqual(['party_a_name']);
    expect(template.lockedClauses.map((c) => c.clauseNo)).toEqual([1, 3]);
    expect(template.fillableFields.map((f) => f.key)).toEqual(['party_a_name', 'contract_total_price']);
    expect(template.fillableFields[0].required).toBe(true);
    expect(config.reviewRules).toHaveLength(1);
    expect(config.reviewRules[0]).toMatchObject({
      id: 'pay-001',
      category: 'payment',
      title: '大小写金额不一致',
      severity: 'high',
      enabled: true,
      defaultTier: 'must_hold',
      tiers: ['must_hold', 'priority', 'concede'],
      basis: '公司规则 · 合同注意事项 四-1',
    });
    expect(config.reviewRules[0].revisions.a).toContain('合同总价为人民币');
    expect(config.knowledge).toEqual({
      datasetIds: ['ds_contract_business', 'ds_software_rd'],
      datasets: [
        { id: 'ds_contract_business', name: '合同商务', docCount: 608 },
        { id: 'ds_software_rd', name: '软研', docCount: 103 },
      ],
      missingDatasetCount: 1,
      datasetIdsEmptySemantics: 'none',
      topK: 8,
      similarityThreshold: 0.55,
    });
    expect(config.lawLibrary).toEqual({
      id: 'prc-contract-law',
      version: '2026.12',
      updatedAt: '2026-12-20T09:00:00+08:00',
      checksum: '3bc337147ae64da9402e1bc586b6bd34a5e4113b1208f71755c3bea2bb8fe90f',
      entryCount: 96,
    });
    expect(config.warnings).toEqual([]);
    expect(config.templateForbiddenCount).toBe(0);
    expect(isNormalizedContractConfig(config)).toBe(true);
  });

  it('keeps templates/clauses/locked_clauses/fillable_fields input order (never sorts)', () => {
    const data = publishedData();
    const template = data.templates[0];
    template.clauses = [...template.clauses].reverse();
    template.locked_clauses = [...template.locked_clauses].reverse();
    template.fillable_fields = [...template.fillable_fields].reverse();
    const config = adaptContractConfig(data);
    expect(config.templates[0].clauses.map((c) => c.clauseNo)).toEqual([3, 1]);
    expect(config.templates[0].lockedClauses.map((c) => c.clauseNo)).toEqual([3, 1]);
    expect(config.templates[0].fillableFields.map((f) => f.key)).toEqual(['contract_total_price', 'party_a_name']);
  });

  it('maps restricted forbidden/missing templates to exact counts only and never leaks into configSummary', () => {
    for (const name of ['template-forbidden', 'template-missing'] as const) {
      const payload = templateFixture(name);
      const config = adaptContractConfig(withTemplate(payload));
      const template = config.templates[0];
      expect(template.templateAccess).toBe(payload.template_access);
      expect(template.lockedClauseCount).toBe(2);
      expect(template.fillableFieldCount).toBe(2);
      expect(template.documentName).toBeUndefined();
      expect(template.clauses).toEqual([]);
      expect(template.lockedClauses).toEqual([]);
      expect(template.fillableFields).toEqual([]);
      expect(config.diagnostics.some((d) => d.code === 'template_invalid')).toBe(false);

      const summary = buildConfigSummary(config, 'enterprise');
      expect(summary.template).toEqual({
        templateId: 'tpl_2026_software_dev',
        templateAccess: payload.template_access,
        lockedCount: 2,
        fillableCount: 2,
      });
      expect(Object.keys(summary.template ?? {}).sort()).toEqual([
        'fillableCount', 'lockedCount', 'templateAccess', 'templateId',
      ]);
      const serialized = JSON.stringify(summary);
      expect(serialized).not.toContain('doc_2026_software_dev_template');
      expect(serialized).not.toContain('2026 版软件委托开发合同模板');
      expect(serialized).not.toContain('甲方、乙方的全称');
    }
  });

  it('defaults restricted template counts to 0 when count fields are missing', () => {
    const payload = templateFixture('template-forbidden-missing-counts');
    const { template, diagnostics } = parseTemplateWire(payload);
    expect(template?.templateAccess).toBe('forbidden');
    expect(template?.lockedClauseCount).toBe(0);
    expect(template?.fillableFieldCount).toBe(0);
    expect(template?.clauses).toEqual([]);
    expect(template?.documentName).toBeUndefined();
    expect(diagnostics).toEqual([]);
  });

  it('maps disabled template with comparisonEnabled=false and keeps ok arrays', () => {
    const payload = templateFixture('template-disabled');
    const { template } = parseTemplateWire(payload);
    expect(template?.templateAccess).toBe('ok');
    expect(template?.comparisonEnabled).toBe(false);
    expect(template?.clauses).toHaveLength(2);
    expect(template?.lockedClauseCount).toBe(2);
    // additive：configSummary 透出 comparisonEnabled=false 供 UI 显示「模板检查未启用」
    const config = adaptContractConfig(withTemplate(payload));
    expect(buildConfigSummary(config, 'enterprise').template?.comparisonEnabled).toBe(false);
  });

  it('maps ok missing comparison_enabled to null (never coerces to false) + template_invalid diagnostic', () => {
    const payload = templateFixture('template-invalid-missing-comparison-enabled');
    const { template, diagnostics } = parseTemplateWire(payload);
    expect(template?.templateAccess).toBe('ok');
    expect(template?.comparisonEnabled).toBeNull();
    expect(template?.comparisonEnabled).not.toBe(false);
    expect(diagnostics.map((d) => d.code)).toContain('template_invalid');
    const config = adaptContractConfig(withTemplate(payload));
    expect(config.templates[0].comparisonEnabled).toBeNull();
    expect(config.diagnostics.some((d) => d.code === 'template_invalid')).toBe(true);
  });

  it('maps ok missing version to undefined + template_invalid diagnostic', () => {
    const payload = templateFixture('template-invalid-missing-version');
    const { template, diagnostics } = parseTemplateWire(payload);
    expect(template?.version).toBeUndefined();
    expect(template?.comparisonEnabled).toBe(true);
    expect(diagnostics.some((d) => d.code === 'template_invalid' && d.path.endsWith('.version'))).toBe(true);
    const config = adaptContractConfig(withTemplate(payload));
    expect(config.templates[0].version).toBeUndefined();
    const summary = buildConfigSummary(config, 'enterprise');
    expect('version' in (summary.template ?? {})).toBe(false);
  });

  it('maps ok missing clauses to empty clauses + template_clauses_invalid diagnostic', () => {
    const payload = templateFixture('template-ok-clauses-missing');
    const { template, diagnostics } = parseTemplateWire(payload);
    expect(template?.templateAccess).toBe('ok');
    expect(template?.comparisonEnabled).toBe(true);
    expect(template?.clauses).toEqual([]);
    expect(diagnostics.some((d) => d.code === 'template_clauses_invalid')).toBe(true);
    expect(template?.structureInvalid).toBe(true);
    expect(template?.lockedClauseCount).toBe(2);
    expect(template?.fillableFieldCount).toBe(2);
  });

  it('B4: malformed ok template structure is preserved as structureInvalid + template_clauses_invalid (never silently defaulted)', () => {
    const cases: Array<[string, (p: any) => void, string]> = [
      ['missing locked_clauses', (p) => { delete p.locked_clauses; }, 'locked_clauses'],
      ['missing fillable_fields', (p) => { delete p.fillable_fields; }, 'fillable_fields'],
      ['locked_clauses string', (p) => { p.locked_clauses = 'oops'; }, 'locked_clauses'],
      ['fillable_fields string', (p) => { p.fillable_fields = 'oops'; }, 'fillable_fields'],
      ['clause missing locked', (p) => { delete p.clauses[0].locked; }, 'clauses'],
      ['clause missing fillable', (p) => { delete p.clauses[0].fillable; }, 'clauses'],
      ['clause missing fillable_fields', (p) => { delete p.clauses[0].fillable_fields; }, 'clauses'],
      ['clause fillable_fields string', (p) => { p.clauses[0].fillable_fields = 'party_a_name'; }, 'clauses'],
      ['clause non-string fillable field', (p) => { p.clauses[0].fillable_fields = [1]; }, 'clauses'],
      ['fillable required non-boolean', (p) => { p.fillable_fields[0].required = 'yes'; }, 'fillable_fields'],
    ];
    for (const [name, mutate, pathSuffix] of cases) {
      const payload = templateFixture('template-ok');
      mutate(payload);
      const { template, diagnostics } = parseTemplateWire(payload);
      expect(template, name).not.toBeNull();
      expect(template?.templateAccess, name).toBe('ok');
      expect(template?.structureInvalid, name).toBe(true);
      const diags = diagnostics.filter((d) => d.code === 'template_clauses_invalid');
      expect(diags.length, name).toBeGreaterThan(0);
      expect(diags.some((d) => d.path.endsWith(pathSuffix)), name).toBe(true);
    }
    // 合法 template-ok 不带 structureInvalid / 结构错误诊断
    const ok = parseTemplateWire(templateFixture('template-ok'));
    expect(ok.template?.structureInvalid).toBeUndefined();
    expect(ok.diagnostics.some((d) => d.code === 'template_clauses_invalid')).toBe(false);
  });

  it('builds sanitized configSummary (no etag/rules/clauses; enterprise values; builtin defaults)', () => {
    const config = adaptContractConfig(publishedData());
    const summary = buildConfigSummary(config, 'enterprise');
    expect(summary.source).toBe('enterprise');
    expect(summary.configVersion).toBe(3);
    expect(summary.checklistLabel).toBe('辰普森标准清单 v3');
    expect(summary.company).toEqual({
      legalName: '辰普森（上海）数字科技有限公司',
      aliases: ['辰普森', '辰普森科技'],
    });
    expect(summary.role).toEqual({ defaultOurRole: 'party_b', negotiationScale: 'balanced' });
    expect(summary.businessLines).toEqual(['bim', 'software', 'procurement']);
    expect(summary.template).toEqual({
      templateId: 'tpl_2026_software_dev',
      templateAccess: 'ok',
      version: '2026.12',
      documentName: '2026 版软件委托开发合同模板.docx',
      lockedCount: 2,
      fillableCount: 2,
      comparisonEnabled: true,
    });
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('reviewRules');
    expect(serialized).not.toContain('review_rules');
    expect(serialized).not.toContain('大小写金额不一致');
    expect(serialized).not.toContain('合同总价大小写不一致');
    expect(serialized).not.toContain('合同总价为人民币（大写）');
    expect(serialized).not.toContain('甲方、乙方的全称、统一社会信用代码');
    expect(serialized).not.toContain('etag');
    expect(serialized).not.toContain('cr-3-');

    const builtin = buildConfigSummary(null, 'builtin');
    expect(builtin).toEqual({
      source: 'builtin',
      configVersion: null,
      checklistLabel: '通用内置清单',
      company: {},
      role: { defaultOurRole: 'party_b' },
      businessLines: [],
      template: null,
    });
    expect(buildConfigSummary(createBuiltinConfig(), 'builtin')).toEqual(builtin);
  });

  it('defaults missing checklist_name to 企业审查清单', () => {
    const data = publishedData();
    delete data.checklist_name;
    const config = adaptContractConfig(data);
    expect(config.checklistName).toBe('企业审查清单');
    expect(buildConfigSummary(config, 'enterprise').checklistLabel).toBe('企业审查清单');
  });

  it('ignores unknown top-level fields, unknown business lines and skips unknown rule enums with diagnostics', () => {
    const data = publishedData();
    data.future_field = { nested: true };
    data.business_lines = ['bim', 'unknown_line', 'software'];
    data.review_rules = [
      ...data.review_rules,
      {
        ...data.review_rules[0],
        id: 'bad-category',
        category: 'not_a_category',
      },
      {
        ...data.review_rules[0],
        id: 'bad-severity',
        severity: 'critical',
      },
      {
        ...data.review_rules[0],
        id: 'bad-tier',
        default_tier: 'urgent',
      },
      {
        id: 'missing-revisions',
        category: 'payment',
        title: '缺少改法',
        severity: 'high',
      },
    ];
    const config = adaptContractConfig(data);
    expect(config.reviewRules.map((r) => r.id)).toEqual(['pay-001']);
    expect(config.businessLines).toEqual(['bim', 'software']);
    const codes = config.diagnostics.map((d) => d.code);
    expect(codes).toContain('unknown_field_ignored');
    expect(codes).toContain('unknown_business_line');
    expect(codes).toContain('unknown_rule_category');
    expect(codes).toContain('unknown_rule_severity');
    expect(codes).toContain('unknown_rule_tier');
    expect(codes).toContain('invalid_rule');
    // 未被映射成 medium/high/priority 的伪规则
    expect(config.reviewRules.some((r) => r.id.startsWith('bad-'))).toBe(false);
  });

  it('handles payloads close to 256KB without crashing', () => {
    const data = publishedData();
    data.ignored_padding = 'x'.repeat(248 * 1024);
    const config = adaptContractConfig(data);
    expect(config.configVersion).toBe(3);
    expect(config.reviewRules).toHaveLength(1);
  });

  it('uses tolerant defaults for missing knowledge/law fields and clamps out-of-range knowledge knobs', () => {
    const data = publishedData();
    data.knowledge = {
      dataset_ids: ['ds_contract_business'],
      datasets: [{ id: 'ds_contract_business', name: '合同商务', doc_count: 608 }],
      missing_dataset_count: 2,
      top_k: 99,
      similarity_threshold: 0.1,
    };
    delete data.law_library;
    const config = adaptContractConfig(data);
    expect(config.knowledge.datasetIdsEmptySemantics).toBe('none');
    expect(config.knowledge.missingDatasetCount).toBe(2);
    expect(config.knowledge.topK).toBe(20);
    expect(config.knowledge.similarityThreshold).toBe(0.4);
    expect(config.lawLibrary).toMatchObject({ id: '', version: '', checksum: '', entryCount: 0 });
    const codes = config.diagnostics.map((d) => d.code);
    expect(codes).toContain('missing_field');
  });

  it('keeps datasetIdsEmptySemantics=none for empty bindings and all-inaccessible bindings', () => {
    const empty = adaptContractConfig(readFixture('config-knowledge-empty-binding').response.body.data);
    expect(empty.knowledge).toEqual({
      datasetIds: [],
      datasets: [],
      missingDatasetCount: 0,
      datasetIdsEmptySemantics: 'none',
      topK: 8,
      similarityThreshold: 0.55,
    });
    const missing = adaptContractConfig(readFixture('config-datasets-missing-count').response.body.data);
    expect(missing.knowledge.datasetIds).toEqual(['ds_contract_business']);
    expect(missing.knowledge.missingDatasetCount).toBe(2);
    expect(missing.knowledge.datasetIdsEmptySemantics).toBe('none');
    const noneAccessible = adaptContractConfig(readFixture('config-knowledge-no-accessible').response.body.data);
    expect(noneAccessible.knowledge.datasetIds).toEqual([]);
    expect(noneAccessible.knowledge.missingDatasetCount).toBe(2);
    expect(noneAccessible.knowledge.datasetIdsEmptySemantics).toBe('none');
  });

  it('throws readable validation errors for invalid required blocks (no server message)', () => {
    const emptyCompany = publishedData();
    emptyCompany.company.legal_name = '';
    expect(() => adaptContractConfig(emptyCompany)).toThrow(ContractConfigValidationError);
    expect(() => adaptContractConfig(emptyCompany)).toThrow(/company\.legal_name/);

    const missingCompany = publishedData();
    delete missingCompany.company;
    expect(() => adaptContractConfig(missingCompany)).toThrow(/company/);

    const badVersion = publishedData();
    badVersion.config_version = 0;
    expect(() => adaptContractConfig(badVersion)).toThrow(/config_version/);

    const badTemplates = publishedData();
    badTemplates.templates = 'oops';
    expect(() => adaptContractConfig(badTemplates)).toThrow(/templates/);

    expect(adaptContractConfig(readFixture('config-published-v3-ok').response.body.data).configVersion).toBe(3);
  });

  it('rejects corrupted normalized config for cache validation', () => {
    const config = adaptContractConfig(publishedData());
    expect(isNormalizedContractConfig(config)).toBe(true);
    expect(isNormalizedContractConfig({ ...config, knowledge: { ...config.knowledge, datasetIdsEmptySemantics: 'all' } })).toBe(false);
    expect(isNormalizedContractConfig({ ...config, reviewRules: [{ id: 'x' }] })).toBe(false);
    expect(isNormalizedContractConfig(null)).toBe(false);
  });
});
