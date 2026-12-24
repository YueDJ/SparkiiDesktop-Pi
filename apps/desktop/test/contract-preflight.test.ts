import { describe, expect, it } from 'vitest';
import { runPreflight } from '../shared/contract-review/preflight/run.js';
import { loadSeed } from '../shared/contract-review/seed/load.js';
import { resolveEffectiveRules } from '../shared/contract-review/rules/resolve.js';
import { loadTemplateFixture, loadGoldenText, structureFromText } from './contract-fixture-helpers.js';

const seed = loadSeed();

describe('runPreflight (R3 pure function)', () => {
  it('detects contractType/source/confidence and myRole from company legalName', () => {
    const text = loadGoldenText('golden-software-01');
    const structure = structureFromText(text);
    const result = runPreflight({
      structure,
      fileName: 'golden-software-01.txt',
      company: { legalName: '启明智造软件有限公司', aliases: ['启明智造'] },
      role: { defaultOurRole: 'party_a' },
    });
    expect(result.contractType).toBe('software');
    expect(result.contractTypeSource).toBe('detected');
    expect(result.contractTypeConfidence).toBeGreaterThan(0.5);
    expect(result.myRole).toBe('party_b');
    expect(result.myRoleLabel).toBe('乙方');
    expect(result.businessLines).toEqual([]);
    expect(result.checklistPreview?.checklistLabel).toBe('通用内置清单');
    const ids = result.checklistPreview!.effectiveRuleIds;
    expect(ids).toContain('gen-001');
    expect(ids).not.toContain('software-001'); // 未选业务线，专项排除
    expect(result.checklistPreview!.enabledCount).toBe(ids.length);
    expect(result.checklistPreview!.byCategory.general).toBeGreaterThan(0);
  });

  it('falls back to configured default role; aliases are blacklist and never identify our role', () => {
    const structure = structureFromText(loadGoldenText('golden-bim-01'));
    const aliasOnly = runPreflight({
      structure,
      company: { aliases: ['华筑数字工程有限公司'] },
      role: { defaultOurRole: 'party_a' },
    });
    expect(aliasOnly.myRole).toBe('party_a');
    expect(aliasOnly.myRoleLabel).toBe('甲方');

    const detectedA = runPreflight({
      structure,
      company: { legalName: '深圳市前海云湾置业有限公司' },
      role: { defaultOurRole: 'party_b' },
    });
    expect(detectedA.myRole).toBe('party_a');
  });

  it('unknown contract type -> other + fallback with low confidence', () => {
    const result = runPreflight({
      structure: structureFromText('合作协议\n双方就共同事项达成一致。'),
    });
    expect(result.contractType).toBe('other');
    expect(result.contractTypeSource).toBe('fallback');
    expect(result.contractTypeConfidence).toBeLessThan(0.5);
    expect(result.myRole).toBe('party_b'); // builtin default role
  });

  it('draftInput overrides contractType/myRole/businessLines and checklistPreview reassembles special rules', () => {
    const structure = structureFromText(loadGoldenText('golden-software-01'));
    const base = runPreflight({
      structure,
      draftInput: { contractType: 'software', myRole: 'party_a', businessLines: ['software'] },
    });
    expect(base.contractType).toBe('software');
    expect(base.myRole).toBe('party_a');
    expect(base.myRoleLabel).toBe('甲方');
    expect(base.businessLines).toEqual(['software']);
    expect(base.checklistPreview?.effectiveRuleIds).toContain('software-001');
    expect(base.checklistPreview?.effectiveRuleIds).not.toContain('scope-003'); // party_b only

    const noSpecial = runPreflight({
      structure,
      draftInput: { contractType: 'software', myRole: 'party_b', businessLines: [] },
    });
    expect(noSpecial.checklistPreview?.effectiveRuleIds).not.toContain('software-001');
  });

  it('uses enterprise checklist preview when config reviewRules provided; does not leak rules full text or clauses', () => {
    const seedGen = seed.rules.find((r) => r.id === 'gen-002')!;
    const reviewRules = [{
      id: seedGen.id,
      category: seedGen.category,
      title: seedGen.title,
      severity: seedGen.severity,
      enabled: true,
      checkpoints: [...seedGen.checkpoints],
      tiers: ['must_hold', 'priority', 'concede'] as ['must_hold', 'priority', 'concede'],
      defaultTier: seedGen.defaultTier,
      revisions: { ...seedGen.revisions },
      basis: seedGen.basis,
    }];
    const result = runPreflight({
      structure: structureFromText('第1条 总则\n双方友好合作。'),
      config: {
        source: 'enterprise',
        reviewRules,
        checklistName: '企业审查清单',
        businessLines: [],
      },
    });
    expect(result.checklistPreview?.checklistLabel).toBe('企业审查清单');
    expect(result.checklistPreview?.effectiveRuleIds).toEqual(['gen-002']);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(seedGen.title);
    expect(serialized).not.toContain(seedGen.revisions.a);

    const custom = runPreflight({
      structure: structureFromText('第1条 总则\n双方友好合作。'),
      config: { source: 'builtin', businessLines: ['bim'] },
      draftInput: { contractType: 'bim' },
    });
    expect(custom.checklistPreview?.checklistLabel).toBe('通用内置清单');
    expect(custom.businessLines).toEqual(['bim']);
    expect(custom.checklistPreview?.effectiveRuleIds).toContain('bim-001');
  });

  it('template summary: ok includes name/version; forbidden/missing hides name/version and leaks no arrays', () => {
    const ok = loadTemplateFixture('template-ok');
    const okResult = runPreflight({
      structure: structureFromText('第1条 总则'),
      config: { template: ok },
    });
    expect(okResult.templateSummary).toMatchObject({
      templateId: ok.templateId,
      templateAccess: 'ok',
      version: '2026.12',
      documentName: '2026 版软件委托开发合同模板.docx',
      lockedCount: 2,
      fillableCount: 2,
      comparisonEnabled: true,
    });
    const disabled = runPreflight({
      structure: structureFromText('第1条 总则'),
      config: { template: loadTemplateFixture('template-disabled') },
    });
    expect(disabled.templateSummary?.comparisonEnabled).toBe(false);
    expect(disabled.templateSummary?.templateAccess).toBe('ok');

    const forbidden = loadTemplateFixture('template-forbidden');
    const restricted = runPreflight({
      structure: structureFromText('第1条 总则'),
      config: { template: forbidden },
    });
    expect(restricted.templateSummary).toEqual({
      templateId: forbidden.templateId,
      templateAccess: 'forbidden',
      lockedCount: 2,
      fillableCount: 2,
    });
    const serialized = JSON.stringify(restricted.templateSummary);
    expect(serialized).not.toContain('2026 版软件');
    expect(serialized).not.toContain('"version"');
    expect(serialized).not.toContain('documentName');
    const missing = runPreflight({
      structure: structureFromText('第1条 总则'),
      config: { template: loadTemplateFixture('template-missing') },
    });
    expect(missing.templateSummary?.templateAccess).toBe('missing');
    expect(missing.templateSummary).not.toHaveProperty('version');
    expect(missing.templateSummary).not.toHaveProperty('documentName');
  });

  it('accepts precomputed effectiveRules for preview', () => {
    const effective = resolveEffectiveRules(seed, null, {
      contractType: 'bim',
      myRole: 'party_b',
      businessLines: ['bim'],
    });
    const result = runPreflight({
      structure: structureFromText(loadGoldenText('golden-bim-01')),
      effectiveRules: effective,
    });
    expect(result.checklistPreview?.effectiveRuleIds).toEqual(effective.rules.map((r) => r.id));
  });
});
