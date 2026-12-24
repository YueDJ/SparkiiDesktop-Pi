import { describe, expect, it } from 'vitest';
import { loadSeed } from '../shared/contract-review/seed/load.js';
import { resolveEffectiveRules } from '../shared/contract-review/rules/resolve.js';
import { normalizeCheckpointText } from '../shared/contract-review/rules/schema.js';
import type { NormalizedReviewRule } from '../shared/contract-review/types-config.js';
import { getSeedDocument } from '../shared/contract-review/seed/load.js';

const seed = loadSeed();

function seedRule(id: string) {
  return seed.rules.find((rule) => rule.id === id)!;
}

function enterpriseFromSeed(ruleId: string, overrides: Partial<NormalizedReviewRule> = {}): NormalizedReviewRule {
  const rule = seedRule(ruleId);
  return {
    id: rule.id,
    category: rule.category,
    title: rule.title,
    severity: rule.severity,
    enabled: rule.enabled,
    checkpoints: [...rule.checkpoints],
    tiers: ['must_hold', 'priority', 'concede'],
    defaultTier: rule.defaultTier,
    revisions: { ...rule.revisions },
    basis: rule.basis,
    ...overrides,
  };
}

describe('resolveEffectiveRules', () => {
  it('uses full seed when no enterprise config, filters by myRole/contractType/businessLines', () => {
    const all = resolveEffectiveRules(seed, null, {
      contractType: 'bim',
      myRole: 'party_b',
      businessLines: ['bim'],
    });
    expect(all.source).toBe('seed');
    expect(all.seedVersion).toBe('2026.12.0');
    const ids = all.rules.map((rule) => rule.id);
    expect(ids).toContain('gen-001');
    expect(ids).toContain('bim-001');
    expect(ids).toContain('scope-003'); // party_b only
    expect(ids).not.toContain('software-001');
    expect(ids).not.toContain('procure-001');
    expect(ids.every((id) => !id.startsWith('software-') && !id.startsWith('procure-'))).toBe(true);

    const partyA = resolveEffectiveRules(seed, null, {
      contractType: 'bim',
      myRole: 'party_a',
      businessLines: ['bim'],
    });
    expect(partyA.rules.map((r) => r.id)).not.toContain('scope-003');
    expect(partyA.rules.map((r) => r.id)).not.toContain('pay-004');
    expect(partyBIds()).not.toEqual(partyA.rules.map((r) => r.id));

    function partyBIds() {
      return all.rules.map((r) => r.id);
    }
  });

  it('strictly excludes special business-line rules when business line not selected', () => {
    const none = resolveEffectiveRules(seed, null, {
      contractType: 'bim',
      myRole: 'party_b',
      businessLines: [],
    });
    expect(none.rules.some((r) => r.category.endsWith('_special'))).toBe(false);
    expect(none.rules.map((r) => r.id)).not.toContain('bim-001');

    const softwareSelected = resolveEffectiveRules(seed, null, {
      contractType: 'software',
      myRole: 'party_b',
      businessLines: ['software'],
    });
    expect(softwareSelected.rules.map((r) => r.id)).toContain('software-001');
    expect(softwareSelected.rules.map((r) => r.id)).not.toContain('bim-001');
  });

  it('enterprise config is full replacement (no seed rules auto-appended)', () => {
    const enterprise = {
      reviewRules: [enterpriseFromSeed('gen-002')],
    };
    const resolved = resolveEffectiveRules(seed, enterprise, {
      contractType: 'other',
      myRole: 'party_b',
      businessLines: [],
    });
    expect(resolved.source).toBe('enterprise');
    expect(resolved.allRules.map((r) => r.id)).toEqual(['gen-002']);
    expect(resolved.rules.map((r) => r.id)).toEqual(['gen-002']);

    const empty = resolveEffectiveRules(seed, { reviewRules: [] }, {
      contractType: 'bim',
      myRole: 'party_b',
      businessLines: ['bim'],
    });
    expect(empty.source).toBe('enterprise');
    expect(empty.allRules).toEqual([]);
    expect(empty.rules).toEqual([]);
  });

  it('inherits stable checkpointId/checker/legal_basis_refs by text fingerprint across reorder/insert (B10)', () => {
    const original = seedRule('gen-002');
    const cp1 = original.checkpoints[0]!;
    const cp2 = original.checkpoints[1]!;
    const enterpriseRule = enterpriseFromSeed('gen-002', {
      checkpoints: ['企业新增检查点（无 checker）', cp2, cp1],
    });
    const resolved = resolveEffectiveRules(seed, { reviewRules: [enterpriseRule] }, {
      contractType: 'other',
      myRole: 'party_b',
      businessLines: [],
    });
    const rule = resolved.rules.find((r) => r.id === 'gen-002')!;
    expect(rule.checkPoints.map((cp) => cp.id)).toEqual(['cp1', 'gen-002-cp2', 'gen-002-cp1']);
    const inherited = rule.checkPoints[2]!;
    expect(inherited.id).toBe('gen-002-cp1');
    expect(inherited.checker?.key).toBe('party.consistency');
    expect(inherited.legalBasisRefs.map((r) => r.articleNo)).toContain('第四百七十条');
    expect(rule.checkPoints[0]!.checker).toBeUndefined();
    expect(resolved.diagnostics.skippedCheckers).toBe(0);
  });

  it('does not inherit checker when checkpoint text rewritten; increments skippedCheckers and does not guess by index', () => {
    const original = seedRule('gen-002');
    const cp1 = original.checkpoints[0]!;
    const cp2 = original.checkpoints[1]!;
    const rewritten = `${cp1}（企业改写）`;
    const enterpriseRule = enterpriseFromSeed('gen-002', {
      checkpoints: [rewritten, cp2],
    });
    const resolved = resolveEffectiveRules(seed, { reviewRules: [enterpriseRule] }, {
      contractType: 'other',
      myRole: 'party_b',
      businessLines: [],
    });
    const rule = resolved.rules.find((r) => r.id === 'gen-002')!;
    expect(rule.checkPoints[0]!.checker).toBeUndefined();
    expect(rule.checkPoints[0]!.id).not.toBe('gen-002-cp1');
    expect(rule.checkPoints[1]!.id).toBe('gen-002-cp2');
    expect(resolved.diagnostics.skippedCheckers).toBe(1);
  });

  it('normalizes whitespace/fullwidth when matching checkpoint text', () => {
    const original = seedRule('gen-002');
    const cp1 = original.checkpoints[0]!;
    const cp2 = original.checkpoints[1]!;
    const spaced = `  ${cp1.replace('，', '， ')}  `;
    const enterpriseRule = enterpriseFromSeed('gen-002', { checkpoints: [spaced, cp2] });
    const resolved = resolveEffectiveRules(seed, { reviewRules: [enterpriseRule] }, {
      contractType: 'other',
      myRole: 'party_b',
      businessLines: [],
    });
    const rule = resolved.rules.find((r) => r.id === 'gen-002')!;
    expect(normalizeCheckpointText(rule.checkPoints[0]!.text)).toBe(normalizeCheckpointText(cp1));
    expect(rule.checkPoints[0]!.id).toBe('gen-002-cp1');
    expect(rule.checkPoints[0]!.checker?.key).toBe('party.consistency');
  });

  it('keeps unknown enterprise rule ids with source=enterprise and warning', () => {
    const unknown: NormalizedReviewRule = {
      id: 'ent-custom-999',
      category: 'payment',
      title: '企业自定义',
      severity: 'medium',
      enabled: true,
      checkpoints: ['检查付款节点'],
      tiers: ['must_hold', 'priority', 'concede'],
      defaultTier: 'priority',
      revisions: { a: 'A', b: 'B', c: 'C' },
      basis: '企业规则',
    };
    const resolved = resolveEffectiveRules(seed, { reviewRules: [unknown] }, {
      contractType: 'other',
      myRole: 'party_b',
      businessLines: [],
    });
    expect(resolved.diagnostics.unknownSeedRuleIds).toEqual(['ent-custom-999']);
    expect(resolved.rules).toHaveLength(1);
    const rule = resolved.rules[0]!;
    expect(rule.source).toBe('enterprise');
    expect(rule.contractTypes).toEqual(['*']);
    expect(rule.roles).toEqual(['*']);
    expect(rule.checkPoints[0]!.checker).toBeUndefined();
  });

  it('skips invalid enum/tiers rules and counts skippedRules; ignores unknown business lines', () => {
    const badCategory = enterpriseFromSeed('gen-002', { category: 'not_a_category' as any });
    const badSeverity = enterpriseFromSeed('gen-003', { severity: 'critical' as any });
    const badTier = enterpriseFromSeed('party-001', { defaultTier: 'wish' as any });
    const badTiers = enterpriseFromSeed('party-002', { tiers: ['a', 'b', 'c'] as any });
    const good = enterpriseFromSeed('gen-001');
    const resolved = resolveEffectiveRules(seed, {
      reviewRules: [badCategory, badSeverity, badTier, badTiers, good],
      businessLines: ['bim', 'unknown-line' as any],
    }, {
      contractType: 'other',
      myRole: 'party_b',
    });
    expect(resolved.diagnostics.skippedRules).toBe(4);
    expect(resolved.allRules.map((r) => r.id)).toEqual(['gen-001']);
    expect(resolved.businessLines).toEqual(['bim']);
  });

  it('enabled=false is kept in allRules but never enters new review', () => {
    const disabled = enterpriseFromSeed('gen-002', { enabled: false });
    const resolved = resolveEffectiveRules(seed, { reviewRules: [disabled] }, {
      contractType: 'other',
      myRole: 'party_b',
      businessLines: [],
    });
    expect(resolved.allRules.map((r) => r.id)).toEqual(['gen-002']);
    expect(resolved.rules).toEqual([]);
  });

  it('seed checkPoints carry legalBasisRefs hints and template bindings', () => {
    const resolved = resolveEffectiveRules(seed, null, {
      contractType: 'other',
      myRole: 'party_b',
      businessLines: [],
    });
    const gen001 = resolved.rules.find((r) => r.id === 'gen-001')!;
    expect(gen001.checkPoints.map((cp) => cp.id).sort()).toEqual([
      'cp-template-fillable-missing',
      'cp-template-lock-changed',
      'cp-template-mismatch',
    ]);
    const lock = gen001.checkPoints.find((cp) => cp.id === 'cp-template-lock-changed')!;
    expect(lock.checker?.key).toBe('template.lock-changed');
    expect(lock.legalBasisRefs.length).toBe(2);
    const gen002 = getSeedDocument().rules.find((r) => r.id === 'gen-002')!;
    expect(gen002.checkpoints.length).toBe(2);
  });
});
