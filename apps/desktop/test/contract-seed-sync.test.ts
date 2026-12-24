import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSeed, getSeedDocument, getSeedVersion } from '../shared/contract-review/seed/load.js';
import { validateSeedDocument, SeedValidationError } from '../shared/contract-review/seed/schema.js';
import { normalizeSeedContractType, adaptSeedDocument } from '../shared/contract-review/seed/adapter.js';
import { normalizeCheckpointText } from '../shared/contract-review/rules/schema.js';
import { FIXTURES_ROOT } from './contract-fixture-helpers.js';

describe('contract seed sync (B11/R5)', () => {
  it('platform-seed-ids fixture (ascending) matches seed rule ids exactly', () => {
    const fixturePath = join(FIXTURES_ROOT, 'seed/platform-seed-ids.json');
    const fixtureRaw = readFileSync(fixturePath, 'utf8');
    const fixture = JSON.parse(fixtureRaw) as string[];
    expect(fixtureRaw.endsWith('\n')).toBe(true);
    expect(fixture.length).toBe(45);
    expect([...fixture].sort()).toEqual(fixture);
    const doc = getSeedDocument();
    const seedIds = doc.rules.map((rule) => rule.id).sort();
    expect(seedIds).toEqual(fixture);
    expect(seedIds.join(',')).toBe(fixture.join(','));
  });

  it('seed loads and validates internal schema; seedVersion exposed', () => {
    const seed = loadSeed();
    expect(seed.seedVersion).toBe('2026.12.0');
    expect(getSeedVersion()).toBe('2026.12.0');
    expect(seed.rules).toHaveLength(45);
    for (const rule of seed.rules) {
      expect(rule.checkpoints.length).toBeGreaterThan(0);
      expect(rule.revisions.a.length).toBeGreaterThan(0);
      expect(rule.revisions.b.length).toBeGreaterThan(0);
      expect(rule.revisions.c.length).toBeGreaterThan(0);
    }
  });

  it('seed schema validation fails loud on invalid shape / unknown enum', () => {
    expect(() => validateSeedDocument({ schemaVersion: 1, seedVersion: 'x', rules: [] })).toThrow(SeedValidationError);
    expect(() => validateSeedDocument({
      schemaVersion: 1,
      seedVersion: 'x',
      rules: [{
        id: 'r1',
        category: 'unknown' as any,
        title: 't',
        severity: 'high',
        enabled: true,
        checkpoints: ['c'],
        tiers: ['must_hold', 'priority', 'concede'],
        defaultTier: 'must_hold',
        revisions: { a: 'a', b: 'b', c: 'c' },
        basis: '',
        contractTypes: ['*'],
        roles: ['*'],
      }],
    })).toThrow(/category/);
    // duplicate id
    const base = getSeedDocument().rules[0]!;
    expect(() => validateSeedDocument({
      schemaVersion: 1,
      seedVersion: 'x',
      rules: [base, base],
    })).toThrow(/duplicate rule id/);
  });

  it('maps legacy contract type labels into domain ContractType closed set', () => {
    expect(normalizeSeedContractType('bim_consulting')).toBe('bim');
    expect(normalizeSeedContractType('software_development')).toBe('software');
    expect(normalizeSeedContractType('procurement')).toBe('procurement');
    expect(normalizeSeedContractType('nda')).toBe('nda');
    expect(normalizeSeedContractType('something_unknown')).toBe('other');
    const adapted = adaptSeedDocument(getSeedDocument());
    expect(adapted.rules.find((r) => r.id === 'bim-001')!.contractTypes).toEqual(['bim']);
    expect(adapted.rules.find((r) => r.id === 'software-001')!.contractTypes).toEqual(['software']);
    expect(adapted.rules.find((r) => r.id === 'procure-001')!.contractTypes).toEqual(['procurement']);
  });

  it('gen-001 has three template checker bindings whose match_text matches checkpoints', () => {
    const doc = getSeedDocument();
    const gen001 = doc.rules.find((r) => r.id === 'gen-001')!;
    const metas = gen001._desktop?.checkpoints ?? [];
    expect(metas.filter((m) => m.checker?.key.startsWith('template.')).map((m) => m.id).sort()).toEqual([
      'cp-template-fillable-missing',
      'cp-template-lock-changed',
      'cp-template-mismatch',
    ]);
    for (const meta of metas) {
      expect(gen001.checkpoints.map(normalizeCheckpointText)).toContain(normalizeCheckpointText(meta.match_text));
    }
  });
});
