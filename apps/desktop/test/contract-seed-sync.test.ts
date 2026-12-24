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
