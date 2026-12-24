/**
 * 生效规则与检查点的内部 schema（seed 与 enterprise 两路归一化后的共同形状）。
 */
import type {
  BusinessLine,
  ContractType,
  NegotiationTier,
  OurRole,
  ReviewCategory,
  Severity,
} from '../domain.js';

export interface RuleCheckPoint {
  /** 稳定 checkpoint id：seed `_desktop.checkpoints[].id`（文本指纹命中）或 `cp<index>` 兜底 */
  id: string;
  /** checkpoint 原文（来自生效规则 `checkpoints[]`） */
  text: string;
  question: string;
  failCondition: string;
  tier: NegotiationTier;
  checker?: { key: string; params: Record<string, unknown> };
  legalBasisRefs: Array<{ lawName: string; articleNo: string }>;
}

export interface EffectiveRule {
  id: string;
  category: ReviewCategory;
  title: string;
  severity: Severity;
  enabled: boolean;
  checkpoints: string[];
  checkPoints: RuleCheckPoint[];
  tiers: ['must_hold', 'priority', 'concede'];
  defaultTier: NegotiationTier;
  negotiationTier: NegotiationTier;
  revisions: { a: string; b: string; c: string };
  basis: string;
  contractTypes: Array<ContractType | '*'>;
  roles: Array<OurRole | '*'>;
  source: 'seed' | 'enterprise';
}

/** seed 规则归一化后的形状（seed adapter 输出）。 */
export interface SeedRuleAdapted {
  id: string;
  category: ReviewCategory;
  title: string;
  severity: Severity;
  enabled: boolean;
  checkpoints: string[];
  tiers: ['must_hold', 'priority', 'concede'];
  defaultTier: NegotiationTier;
  negotiationTier: NegotiationTier;
  revisions: { a: string; b: string; c: string };
  basis: string;
  contractTypes: Array<ContractType | '*'>;
  roles: Array<OurRole | '*'>;
  desktopCheckpoints: Array<{
    id: string;
    matchText: string;
    legalBasisRefs: Array<{ lawName: string; articleNo: string }>;
    checker?: { key: string; params: Record<string, unknown> };
  }>;
  source: 'seed';
}

export interface SeedRuleSet {
  schemaVersion: 1;
  seedVersion: string;
  source: 'seed';
  rules: SeedRuleAdapted[];
}

export interface RuleResolutionDiagnostics {
  skippedRules: number;
  skippedCheckers: number;
  unknownSeedRuleIds: string[];
}

export interface EffectiveRuleSet {
  seedVersion: string;
  source: 'seed' | 'enterprise';
  /** 可进入新审核的规则（enabled=true + contractType/myRole/businessLines 过滤后） */
  rules: EffectiveRule[];
  /** 解析后的全部规则（含 disabled；不进新审核，但供快照/排查） */
  allRules: EffectiveRule[];
  businessLines: BusinessLine[];
  diagnostics: RuleResolutionDiagnostics;
}

/**
 * checkpoint 文本指纹归一化：
 * - Unicode NFKC；
 * - 去首尾空白、折叠内部空白；
 * - 拉丁字母 lower-case；
 * 标点保留（seed 与平台文本同步是逐字文本；只容忍空白/全半角差异）。
 */
export function normalizeCheckpointText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .toLowerCase();
}
