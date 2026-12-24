/**
 * seed 内部 schema → 内部领域形状的 adapter。
 *
 * 差异处理（W0 冻结 §4 #2）：
 * - seed/golden 旧标签 `bim_consulting → bim`、`software_development → software`；
 * - 其余 ContractType 同名；未知/歧义 → `other`；
 * - 不扩大 domain.ts ContractType 闭集。
 */
import {
  CONTRACT_TYPE_LABELS,
  type ContractType,
  type NegotiationTier,
  type OurRole,
} from '../domain.js';
import {
  normalizeCheckpointText,
  type SeedRuleAdapted,
  type SeedRuleSet,
} from '../rules/schema.js';
import type { SeedDocument, SeedRule, SeedRuleDesktopMeta } from './schema.js';

const KNOWN_CONTRACT_TYPES = new Set<string>(Object.keys(CONTRACT_TYPE_LABELS));

const LEGACY_CONTRACT_TYPE_MAP: Record<string, ContractType> = {
  bim_consulting: 'bim',
  software_development: 'software',
};

/** 把 seed/平台旧标签映射进内部 ContractType 闭集；未知标签映射为 `other`。 */
export function normalizeSeedContractType(tag: string): ContractType {
  if (tag === '*') return 'other';
  if (Object.prototype.hasOwnProperty.call(LEGACY_CONTRACT_TYPE_MAP, tag)) {
    return LEGACY_CONTRACT_TYPE_MAP[tag]!;
  }
  if (KNOWN_CONTRACT_TYPES.has(tag)) return tag as ContractType;
  return 'other';
}

/** 映射 contractTypes 数组：保留 `'*'` 通配；其余逐个映射（去重）。 */
export function normalizeSeedContractTypes(tags: readonly string[]): Array<ContractType | '*'> {
  if (tags.includes('*')) return ['*'];
  const out: Array<ContractType | '*'> = [];
  for (const tag of tags) {
    const mapped = normalizeSeedContractType(tag);
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}

function normalizeRoles(roles: readonly string[]): Array<OurRole | '*'> {
  if (roles.includes('*')) return ['*'];
  return roles.filter((r): r is OurRole => r === 'party_a' || r === 'party_b');
}

export function defaultTierForRule(rule: SeedRule | SeedRuleAdapted): NegotiationTier {
  return rule.defaultTier;
}

function adaptDesktopCheckpoints(rule: SeedRule): SeedRuleAdapted['desktopCheckpoints'] {
  const meta = rule._desktop as SeedRuleDesktopMeta | undefined;
  const list = meta?.checkpoints ?? [];
  return list.map((cp) => ({
    id: cp.id,
    matchText: cp.match_text,
    legalBasisRefs: (cp.legal_basis_refs ?? []).map((ref) => ({
      lawName: ref.law_name,
      articleNo: ref.article_no,
    })),
    ...(cp.checker
      ? {
          checker: {
            key: cp.checker.key,
            params: { ...(cp.checker.params ?? {}) },
          },
        }
      : {}),
  }));
}

export function adaptSeedRule(rule: SeedRule): SeedRuleAdapted {
  const desktopCheckpoints = adaptDesktopCheckpoints(rule);
  const byText = new Map<string, number>();
  for (const cp of desktopCheckpoints) {
    const key = normalizeCheckpointText(cp.matchText);
    byText.set(key, (byText.get(key) ?? 0) + 1);
  }
  return {
    id: rule.id,
    category: rule.category,
    title: rule.title,
    severity: rule.severity,
    enabled: rule.enabled,
    checkpoints: [...rule.checkpoints],
    tiers: ['must_hold', 'priority', 'concede'],
    defaultTier: rule.defaultTier,
    negotiationTier: rule.defaultTier,
    revisions: { ...rule.revisions },
    basis: rule.basis,
    contractTypes: normalizeSeedContractTypes(rule.contractTypes),
    roles: normalizeRoles(rule.roles),
    desktopCheckpoints,
    source: 'seed',
  };
}

export function adaptSeedDocument(doc: SeedDocument): SeedRuleSet {
  return {
    schemaVersion: 1,
    seedVersion: doc.seedVersion,
    source: 'seed',
    rules: doc.rules.map(adaptSeedRule),
  };
}
