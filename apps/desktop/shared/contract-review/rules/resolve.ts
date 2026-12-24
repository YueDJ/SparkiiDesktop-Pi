/**
 * 生效规则解析（B10/B11/B12/N9）：
 * - 完整清单全量替换（有企业配置只用企业 reviewRules；无配置用 seed）；
 * - 按 seed id 命中企业规则后，checkpoint 按 normalize(text) 文本指纹继承稳定
 *   checkpointId/checker/legalBasisRefs/contractTypes/roles，不按 index 猜；
 * - 未知 rule id 保留为 enterprise + warning；未知枚举/非法规则跳过并计数；
 * - 业务线专项严格按选定业务线装配；enabled=false 不进新审核。
 */
import {
  NEGOTIATION_TIER_LABELS,
  REVIEW_CATEGORY_LABELS,
  SEVERITY_LABELS,
  type BusinessLine,
  type ContractType,
  type NegotiationTier,
  type OurRole,
  type ReviewCategory,
  type Severity,
} from '../domain.js';
import type { NormalizedReviewRule } from '../types-config.js';
import {
  normalizeCheckpointText,
  type EffectiveRule,
  type EffectiveRuleSet,
  type RuleCheckPoint,
} from './schema.js';
import type { SeedRuleAdapted, SeedRuleSet } from './schema.js';
import {
  categoryAllowedForBusinessLines,
  normalizeBusinessLines,
} from './categories.js';

export interface EnterpriseRulesConfig {
  reviewRules: NormalizedReviewRule[];
  businessLines?: BusinessLine[];
  checklistName?: string;
}

export type EnterpriseConfigInput =
  | NormalizedReviewRule[]
  | EnterpriseRulesConfig
  | { reviewRules?: NormalizedReviewRule[]; businessLines?: BusinessLine[]; checklistName?: string }
  | null
  | undefined;

export interface ResolveRulesInput {
  contractType?: ContractType;
  myRole?: OurRole;
  businessLines?: BusinessLine[];
}

const CATEGORY_VALUES = new Set<string>(Object.keys(REVIEW_CATEGORY_LABELS));
const SEVERITY_VALUES = new Set<string>(Object.keys(SEVERITY_LABELS));
const TIER_VALUES = new Set<string>(Object.keys(NEGOTIATION_TIER_LABELS));

interface ValidEnterpriseRule {
  id: string;
  category: ReviewCategory;
  title: string;
  severity: Severity;
  enabled: boolean;
  checkpoints: string[];
  tiers: ['must_hold', 'priority', 'concede'];
  defaultTier: NegotiationTier;
  revisions: { a: string; b: string; c: string };
  basis: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateEnterpriseRule(raw: unknown): ValidEnterpriseRule | null {
  if (!isRecord(raw)) return null;
  const id = raw.id;
  if (typeof id !== 'string' || id.trim().length === 0) return null;
  const category = raw.category;
  if (typeof category !== 'string' || !CATEGORY_VALUES.has(category)) return null;
  const severity = raw.severity;
  if (typeof severity !== 'string' || !SEVERITY_VALUES.has(severity)) return null;
  const defaultTier = raw.defaultTier;
  if (typeof defaultTier !== 'string' || !TIER_VALUES.has(defaultTier)) return null;
  const tiers = raw.tiers;
  if (!Array.isArray(tiers) || tiers.length !== 3
    || tiers[0] !== 'must_hold' || tiers[1] !== 'priority' || tiers[2] !== 'concede') {
    return null;
  }
  if (typeof raw.title !== 'string') return null;
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') return null;
  if (!Array.isArray(raw.checkpoints) || raw.checkpoints.some((c) => typeof c !== 'string')) return null;
  const revisions = raw.revisions;
  if (!isRecord(revisions)
    || typeof revisions.a !== 'string'
    || typeof revisions.b !== 'string'
    || typeof revisions.c !== 'string') {
    return null;
  }
  if (raw.basis !== undefined && typeof raw.basis !== 'string') return null;
  return {
    id,
    category: category as ReviewCategory,
    title: raw.title,
    severity: severity as Severity,
    enabled: raw.enabled !== false,
    checkpoints: raw.checkpoints as string[],
    tiers: ['must_hold', 'priority', 'concede'],
    defaultTier: defaultTier as NegotiationTier,
    revisions: { a: revisions.a, b: revisions.b, c: revisions.c },
    basis: typeof raw.basis === 'string' ? raw.basis : '',
  };
}

function makeMetaMap(rule: SeedRuleAdapted): Map<string, SeedRuleAdapted['desktopCheckpoints']> {
  const map = new Map<string, SeedRuleAdapted['desktopCheckpoints']>();
  for (const meta of rule.desktopCheckpoints) {
    const key = normalizeCheckpointText(meta.matchText);
    const list = map.get(key) ?? [];
    list.push(meta);
    map.set(key, list);
  }
  return map;
}

function buildCheckPointsFromSeed(rule: SeedRuleAdapted): RuleCheckPoint[] {
  const metaMap = makeMetaMap(rule);
  return rule.checkpoints.map((text, index) => {
    const candidates = metaMap.get(normalizeCheckpointText(text));
    const meta = candidates && candidates.length === 1 ? candidates[0] : undefined;
    return {
      id: meta?.id ?? `cp${index + 1}`,
      text,
      question: text,
      failCondition: '',
      tier: rule.defaultTier,
      ...(meta?.checker
        ? { checker: { key: meta.checker.key, params: { ...meta.checker.params } } }
        : {}),
      legalBasisRefs: meta ? meta.legalBasisRefs.map((ref) => ({ ...ref })) : [],
    };
  });
}

function seedToEffectiveRule(rule: SeedRuleAdapted): EffectiveRule {
  return {
    id: rule.id,
    category: rule.category,
    title: rule.title,
    severity: rule.severity,
    enabled: rule.enabled,
    checkpoints: [...rule.checkpoints],
    checkPoints: buildCheckPointsFromSeed(rule),
    tiers: ['must_hold', 'priority', 'concede'],
    defaultTier: rule.defaultTier,
    negotiationTier: rule.defaultTier,
    revisions: { ...rule.revisions },
    basis: rule.basis,
    contractTypes: [...rule.contractTypes],
    roles: [...rule.roles],
    source: 'seed',
  };
}

interface ResolveEnterpriseRuleResult {
  rule: EffectiveRule;
  skippedCheckers: number;
}

function resolveEnterpriseRule(
  enterpriseRule: ValidEnterpriseRule,
  seedRule: SeedRuleAdapted | undefined,
): ResolveEnterpriseRuleResult | null {
  if (!seedRule) {
    // 未知 seed id：保留企业规则（仅 LLM 审查），无任何桌面元数据。
    const checkPoints: RuleCheckPoint[] = enterpriseRule.checkpoints.map((text, index) => ({
      id: `cp${index + 1}`,
      text,
      question: text,
      failCondition: '',
      tier: enterpriseRule.defaultTier,
      legalBasisRefs: [],
    }));
    return {
      rule: {
        id: enterpriseRule.id,
        category: enterpriseRule.category,
        title: enterpriseRule.title,
        severity: enterpriseRule.severity,
        enabled: enterpriseRule.enabled,
        checkpoints: [...enterpriseRule.checkpoints],
        checkPoints,
        tiers: ['must_hold', 'priority', 'concede'],
        defaultTier: enterpriseRule.defaultTier,
        negotiationTier: enterpriseRule.defaultTier,
        revisions: { ...enterpriseRule.revisions },
        basis: enterpriseRule.basis,
        contractTypes: ['*'],
        roles: ['*'],
        source: 'enterprise',
      },
      skippedCheckers: 0,
    };
  }

  const metaMap = makeMetaMap(seedRule);
  const matchedSeedMetaIds = new Set<string>();
  const checkPoints: RuleCheckPoint[] = enterpriseRule.checkpoints.map((text, index) => {
    const candidates = metaMap.get(normalizeCheckpointText(text));
    const meta = candidates && candidates.length === 1 ? candidates[0] : undefined;
    if (meta) matchedSeedMetaIds.add(meta.id);
    const inherited = meta && candidates?.length === 1 ? meta : undefined;
    return {
      id: inherited?.id ?? `cp${index + 1}`,
      text,
      question: text,
      failCondition: '',
      tier: enterpriseRule.defaultTier,
      ...(inherited?.checker
        ? { checker: { key: inherited.checker.key, params: { ...inherited.checker.params } } }
        : {}),
      legalBasisRefs: inherited ? inherited.legalBasisRefs.map((ref) => ({ ...ref })) : [],
    };
  });

  // 该 seed 规则原有 checker 的 checkpoint 若未被唯一匹配 → checker 被跳过，计数。
  let skippedCheckers = 0;
  for (const meta of seedRule.desktopCheckpoints) {
    if (meta.checker && !matchedSeedMetaIds.has(meta.id)) skippedCheckers++;
  }

  return {
    rule: {
      id: enterpriseRule.id,
      category: enterpriseRule.category,
      title: enterpriseRule.title,
      severity: enterpriseRule.severity,
      enabled: enterpriseRule.enabled,
      checkpoints: [...enterpriseRule.checkpoints],
      checkPoints,
      tiers: ['must_hold', 'priority', 'concede'],
      defaultTier: enterpriseRule.defaultTier,
      negotiationTier: enterpriseRule.defaultTier,
      revisions: { ...enterpriseRule.revisions },
      basis: enterpriseRule.basis,
      contractTypes: [...seedRule.contractTypes],
      roles: [...seedRule.roles],
      source: 'enterprise',
    },
    skippedCheckers,
  };
}

function extractEnterpriseRules(enterprise: EnterpriseConfigInput): {
  configured: boolean;
  rules: unknown[];
  businessLines: BusinessLine[];
} {
  if (enterprise === null || enterprise === undefined) {
    return { configured: false, rules: [], businessLines: [] };
  }
  if (Array.isArray(enterprise)) {
    return { configured: true, rules: enterprise, businessLines: [] };
  }
  if (isRecord(enterprise)) {
    const rawRules = enterprise.reviewRules;
    return {
      configured: true,
      rules: Array.isArray(rawRules) ? rawRules : [],
      businessLines: normalizeBusinessLines(enterprise.businessLines),
    };
  }
  return { configured: true, rules: [], businessLines: [] };
}

function ruleMatchesInput(
  rule: EffectiveRule,
  input: ResolveRulesInput | undefined,
  businessLines: BusinessLine[],
): boolean {
  if (!categoryAllowedForBusinessLines(rule.category, businessLines)) return false;
  const contractTypes = rule.contractTypes;
  if (input?.contractType !== undefined) {
    if (!contractTypes.includes('*') && !contractTypes.includes(input.contractType)) return false;
  }
  const roles = rule.roles;
  if (input?.myRole !== undefined) {
    if (!roles.includes('*') && !roles.includes(input.myRole)) return false;
  }
  return true;
}

/**
 * 解析生效规则。
 *
 * @param seed 桌面内置 seed（loadSeed()）
 * @param enterprise 企业配置（NormalizedContractConfig / {reviewRules} / NormalizedReviewRule[]）；
 *   null/undefined 表示使用内置 seed
 * @param input 本次审核输入（contractType/myRole/businessLines）用于过滤；不传时仍执行
 *   业务线专项排除（businessLines 默认 []）
 */
export function resolveEffectiveRules(
  seed: SeedRuleSet,
  enterprise?: EnterpriseConfigInput,
  input?: ResolveRulesInput,
): EffectiveRuleSet {
  const seedById = new Map(seed.rules.map((rule) => [rule.id, rule]));
  const enterpriseInfo = extractEnterpriseRules(enterprise);
  const businessLines = normalizeBusinessLines(
    input?.businessLines !== undefined ? input.businessLines : enterpriseInfo.businessLines,
  );

  const allRules: EffectiveRule[] = [];
  const diagnostics = {
    skippedRules: 0,
    skippedCheckers: 0,
    unknownSeedRuleIds: [] as string[],
  };

  if (!enterpriseInfo.configured) {
    for (const seedRule of seed.rules) {
      allRules.push(seedToEffectiveRule(seedRule));
    }
  } else {
    for (const rawRule of enterpriseInfo.rules) {
      const valid = validateEnterpriseRule(rawRule);
      if (!valid) {
        diagnostics.skippedRules++;
        continue;
      }
      const seedRule = seedById.get(valid.id);
      const resolved = resolveEnterpriseRule(valid, seedRule);
      if (!resolved) {
        diagnostics.skippedRules++;
        continue;
      }
      if (!seedRule && !diagnostics.unknownSeedRuleIds.includes(valid.id)) {
        diagnostics.unknownSeedRuleIds.push(valid.id);
      }
      diagnostics.skippedCheckers += resolved.skippedCheckers;
      allRules.push(resolved.rule);
    }
  }

  const effectiveInput: ResolveRulesInput = {
    ...input,
    businessLines,
  };
  const rules = allRules.filter(
    (rule) => rule.enabled && ruleMatchesInput(rule, effectiveInput, businessLines),
  );

  return {
    seedVersion: seed.seedVersion,
    source: enterpriseInfo.configured ? 'enterprise' : 'seed',
    rules,
    allRules,
    businessLines,
    diagnostics,
  };
}

/** 仅按本次输入过滤已解析规则（用于确认条改类型/角色/业务线后重装预览）。 */
export function filterEffectiveRules(
  effectiveRules: EffectiveRuleSet,
  input: ResolveRulesInput,
): EffectiveRuleSet {
  const businessLines = normalizeBusinessLines(
    input.businessLines !== undefined ? input.businessLines : effectiveRules.businessLines,
  );
  const filtered = effectiveRules.allRules.filter(
    (rule) => rule.enabled && ruleMatchesInput(rule, { ...input, businessLines }, businessLines),
  );
  return {
    ...effectiveRules,
    rules: filtered,
    businessLines,
  };
}
