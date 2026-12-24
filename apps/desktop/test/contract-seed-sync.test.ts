import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(
  here,
  'fixtures',
  'contract-review',
  'seed',
  'platform-seed-ids.json',
);
const seedPath = join(
  here,
  '..',
  'shared',
  'contract-review',
  'seed',
  'general-rules.json',
);
const specPath = join(
  here,
  '..',
  '..',
  '..',
  'docs',
  'superpowers',
  'specs',
  '2026-12-24-contract-review-p0-design.md',
);

// Spec §3.4.2 frozen list of 45 rule ids (shared with the platform seed fixture).
const FROZEN_SEED_IDS = [
  'attach-001', 'attach-002', 'attach-003',
  'bim-001', 'bim-002', 'bim-003', 'bim-004',
  'breach-001', 'breach-002', 'breach-003',
  'change-001', 'change-002', 'change-003',
  'delivery-001', 'delivery-002', 'delivery-003',
  'dispute-001', 'dispute-002', 'dispute-003',
  'gen-001', 'gen-002', 'gen-003',
  'ip-001', 'ip-002', 'ip-003',
  'nego-001', 'nego-002', 'nego-003',
  'party-001', 'party-002', 'party-003',
  'pay-001', 'pay-002', 'pay-003', 'pay-004',
  'procure-001', 'procure-002',
  'scope-001', 'scope-002', 'scope-003', 'scope-004',
  'software-001', 'software-002', 'software-003', 'software-004',
];

const TEMPLATE_BINDINGS = [
  { id: 'cp-template-mismatch', checkerKey: 'template.mismatch' },
  { id: 'cp-template-lock-changed', checkerKey: 'template.lock-changed' },
  { id: 'cp-template-fillable-missing', checkerKey: 'template.fillable-missing' },
] as const;

interface SeedCheckpointMeta {
  id: string;
  match_text: string;
  legal_basis_refs?: Array<{ law_name: string; article_no: string }>;
  checker?: { key: string; params?: Record<string, unknown> };
}

interface SeedRule {
  id: string;
  checkpoints: string[];
  _desktop?: { checkpoints?: SeedCheckpointMeta[] };
}

interface SeedFile {
  schemaVersion: number;
  seedVersion: string;
  rules: SeedRule[];
}

const fixtureRaw = readFileSync(fixturePath, 'utf8');
const fixtureIds = JSON.parse(fixtureRaw) as string[];
const seed = JSON.parse(readFileSync(seedPath, 'utf8')) as SeedFile;

function normalizeCheckpointText(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

describe('contract review seed sync', () => {
  it('platform-seed-ids.json is the frozen 45-id ascending list', () => {
    expect(Array.isArray(fixtureIds)).toBe(true);
    expect(fixtureIds).toHaveLength(45);
    expect(fixtureIds.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(fixtureIds).size).toBe(fixtureIds.length);
    expect(fixtureIds).toEqual([...fixtureIds].sort());
    expect(fixtureIds).toEqual(FROZEN_SEED_IDS);
    expect(fixtureRaw.trim()).toBe(JSON.stringify(FROZEN_SEED_IDS));

    const spec = readFileSync(specPath, 'utf8');
    expect(spec).toContain(JSON.stringify(FROZEN_SEED_IDS));
  });

  it('desktop seed rule ids match the fixture exactly', () => {
    expect(seed.schemaVersion).toBe(1);
    expect(seed.rules).toHaveLength(45);
    const seedIds = seed.rules.map((rule) => rule.id);
    expect(new Set(seedIds).size).toBe(seedIds.length);
    expect([...seedIds].sort()).toEqual(fixtureIds);
  });

  it('gen-001 template checkpoint bindings match gen-001.checkpoints[] text', () => {
    const gen001 = seed.rules.find((rule) => rule.id === 'gen-001');
    expect(gen001).toBeDefined();
    if (!gen001) return;

    const payloadCheckpoints = gen001.checkpoints;
    const meta = gen001._desktop?.checkpoints ?? [];
    expect(payloadCheckpoints).toHaveLength(3);
    expect(meta).toHaveLength(3);
    expect(meta.map((cp) => cp.id)).toEqual(TEMPLATE_BINDINGS.map((b) => b.id));
    expect(meta.map((cp) => cp.checker?.key)).toEqual(
      TEMPLATE_BINDINGS.map((b) => b.checkerKey),
    );

    const normalizedPayload = payloadCheckpoints.map(normalizeCheckpointText);
    const normalizedMeta = meta.map((cp) => normalizeCheckpointText(cp.match_text));
    expect(normalizedMeta).toEqual(normalizedPayload);
    expect(new Set(normalizedPayload).size).toBe(3);
    for (const entry of meta) {
      expect(normalizedPayload).toContain(normalizeCheckpointText(entry.match_text));
    }
  });
});

// ---- W3 seed schema / adapter coverage (appended; W7-prep assertions above kept) ----
import {
  getSeedDocument,
  getSeedVersion,
  loadSeed,
} from '../shared/contract-review/seed/load.js';
import { SeedValidationError, validateSeedDocument } from '../shared/contract-review/seed/schema.js';
import { adaptSeedDocument, normalizeSeedContractType } from '../shared/contract-review/seed/adapter.js';

describe('W3 seed schema / adapter', () => {
  it('seed loads and validates internal schema; seedVersion exposed', () => {
    const loaded = loadSeed();
    expect(loaded.seedVersion).toBe('2026.12.0');
    expect(getSeedVersion()).toBe('2026.12.0');
    expect(loaded.rules).toHaveLength(45);
    for (const rule of loaded.rules) {
      expect(rule.checkpoints.length).toBeGreaterThan(0);
      expect(rule.revisions.a.length).toBeGreaterThan(0);
      expect(rule.revisions.b.length).toBeGreaterThan(0);
      expect(rule.revisions.c.length).toBeGreaterThan(0);
    }
  });

  it('seed schema validation fails loud on invalid shape / unknown enum / duplicate id', () => {
    expect(() => validateSeedDocument({ schemaVersion: 1, seedVersion: 'x', rules: [] })).toThrow(SeedValidationError);
    expect(() => validateSeedDocument({
      schemaVersion: 1,
      seedVersion: 'x',
      rules: [{
        id: 'r1',
        category: 'unknown',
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
    const base = getSeedDocument().rules[0]!;
    expect(() => validateSeedDocument({
      schemaVersion: 1,
      seedVersion: 'x',
      rules: [base, base],
    })).toThrow(/duplicate rule id/);
  });

  it('adapter maps legacy contract type labels into domain ContractType closed set', () => {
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
});
