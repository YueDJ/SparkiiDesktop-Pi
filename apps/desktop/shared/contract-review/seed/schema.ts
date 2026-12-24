/**
 * 内置种子（seed）内部领域 schema（N4）。
 *
 * 纪律：
 * - seed 文件使用内部领域 schema（`defaultTier`/顶层 `contractTypes`/`roles`/`_desktop`），
 *   不直接使用平台 wire 字段名（wire→内部只在 W1 `platform-adapter.ts`）。
 * - 校验失败必须 fail loud（抛 `SeedValidationError`），不得静默丢规则。
 */
import {
  NEGOTIATION_TIER_LABELS,
  REVIEW_CATEGORY_LABELS,
  SEVERITY_LABELS,
  type NegotiationTier,
  type OurRole,
  type ReviewCategory,
  type Severity,
} from '../domain.js';

export class SeedValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SeedValidationError';
  }
}

export interface SeedLegalBasisRefHint {
  law_name: string;
  article_no: string;
}

export interface SeedCheckerMeta {
  key: string;
  params?: Record<string, unknown>;
}

export interface SeedCheckpointMeta {
  id: string;
  match_text: string;
  legal_basis_refs?: SeedLegalBasisRefHint[];
  checker?: SeedCheckerMeta;
}

export interface SeedRuleDesktopMeta {
  checkpoints?: SeedCheckpointMeta[];
}

export interface SeedRule {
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
  contractTypes: string[];
  roles: Array<OurRole | '*'>;
  _desktop?: SeedRuleDesktopMeta;
}

export interface SeedDocument {
  schemaVersion: number;
  seedVersion: string;
  rules: SeedRule[];
}

const ROLE_VALUES = new Set<string>(['party_a', 'party_b', '*']);
const TIER_VALUES = new Set<string>(Object.keys(NEGOTIATION_TIER_LABELS));
const SEVERITY_VALUES = new Set<string>(Object.keys(SEVERITY_LABELS));
const CATEGORY_VALUES = new Set<string>(Object.keys(REVIEW_CATEGORY_LABELS));

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new SeedValidationError(`seed schema invalid at ${path}: ${message}`);
}

function assertString(value: unknown, path: string, nonEmpty = true): string {
  if (typeof value !== 'string') fail(path, 'expected string');
  if (nonEmpty && value.trim().length === 0) fail(path, 'expected non-empty string');
  return value;
}

function assertStringArray(value: unknown, path: string, nonEmpty: boolean): string[] {
  if (!Array.isArray(value)) fail(path, 'expected string[]');
  if (nonEmpty && value.length === 0) fail(path, 'expected non-empty array');
  const out: string[] = [];
  value.forEach((item, index) => {
    out.push(assertString(item, `${path}[${index}]`));
  });
  return out;
}

function assertRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(path, 'expected object');
  return value;
}

function validateLegalBasisRefs(value: unknown, path: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) fail(path, 'expected array');
  value.forEach((item, index) => {
    const obj = assertRecord(item, `${path}[${index}]`);
    assertString(obj.law_name, `${path}[${index}].law_name`);
    assertString(obj.article_no, `${path}[${index}].article_no`);
  });
}

function validateCheckpointMeta(value: unknown, path: string): void {
  const obj = assertRecord(value, path);
  assertString(obj.id, `${path}.id`);
  assertString(obj.match_text, `${path}.match_text`);
  validateLegalBasisRefs(obj.legal_basis_refs, `${path}.legal_basis_refs`);
  if (obj.checker !== undefined) {
    const checker = assertRecord(obj.checker, `${path}.checker`);
    assertString(checker.key, `${path}.checker.key`);
    if (checker.params !== undefined && !isRecord(checker.params)) {
      fail(`${path}.checker.params`, 'expected object');
    }
  }
}

function validateRule(raw: unknown, index: number, seenIds: Set<string>): void {
  const path = `rules[${index}]`;
  const rule = assertRecord(raw, path);
  const id = assertString(rule.id, `${path}.id`);
  if (seenIds.has(id)) fail(`${path}.id`, `duplicate rule id ${id}`);
  seenIds.add(id);
  const category = assertString(rule.category, `${path}.category`);
  if (!CATEGORY_VALUES.has(category)) fail(`${path}.category`, `unknown category ${category}`);
  assertString(rule.title, `${path}.title`);
  const severity = assertString(rule.severity, `${path}.severity`);
  if (!SEVERITY_VALUES.has(severity)) fail(`${path}.severity`, `unknown severity ${severity}`);
  if (typeof rule.enabled !== 'boolean') fail(`${path}.enabled`, 'expected boolean');
  assertStringArray(rule.checkpoints, `${path}.checkpoints`, true);
  if (!Array.isArray(rule.tiers) || rule.tiers.length !== 3
    || rule.tiers[0] !== 'must_hold' || rule.tiers[1] !== 'priority' || rule.tiers[2] !== 'concede') {
    fail(`${path}.tiers`, 'expected ["must_hold","priority","concede"]');
  }
  const defaultTier = assertString(rule.defaultTier, `${path}.defaultTier`);
  if (!TIER_VALUES.has(defaultTier)) fail(`${path}.defaultTier`, `unknown defaultTier ${defaultTier}`);
  const revisions = assertRecord(rule.revisions, `${path}.revisions`);
  assertString(revisions.a, `${path}.revisions.a`);
  assertString(revisions.b, `${path}.revisions.b`);
  assertString(revisions.c, `${path}.revisions.c`);
  assertString(rule.basis, `${path}.basis`);
  const contractTypes = assertStringArray(rule.contractTypes, `${path}.contractTypes`, true);
  if (contractTypes.includes('*') && contractTypes.length > 1) {
    // 允许 '*' 单独出现；与其它标签混用视为 schema 错误（避免歧义）。
    fail(`${path}.contractTypes`, 'cannot mix "*" with explicit contract types');
  }
  if (!Array.isArray(rule.roles) || rule.roles.length === 0) {
    fail(`${path}.roles`, 'expected non-empty array');
  }
  rule.roles.forEach((role, roleIndex) => {
    if (typeof role !== 'string' || !ROLE_VALUES.has(role)) {
      fail(`${path}.roles[${roleIndex}]`, `unknown role ${String(role)}`);
    }
  });
  if (rule.roles.includes('*') && rule.roles.length > 1) {
    fail(`${path}.roles`, 'cannot mix "*" with explicit roles');
  }
  if (rule._desktop !== undefined) {
    const desktop = assertRecord(rule._desktop, `${path}._desktop`);
    if (desktop.checkpoints !== undefined) {
      if (!Array.isArray(desktop.checkpoints)) fail(`${path}._desktop.checkpoints`, 'expected array');
      const seenCheckpointIds = new Set<string>();
      desktop.checkpoints.forEach((cp, cpIndex) => {
        validateCheckpointMeta(cp, `${path}._desktop.checkpoints[${cpIndex}]`);
        const id = (cp as SeedCheckpointMeta).id;
        if (seenCheckpointIds.has(id)) {
          fail(`${path}._desktop.checkpoints[${cpIndex}].id`, `duplicate checkpoint id ${id}`);
        }
        seenCheckpointIds.add(id);
      });
    }
  }
}

/** 校验内部 seed 文档；任何结构/枚举错误立即 throw（fail loud）。 */
export function validateSeedDocument(raw: unknown): SeedDocument {
  const doc = assertRecord(raw, 'seed');
  if (doc.schemaVersion !== 1) fail('schemaVersion', `unsupported schemaVersion ${String(doc.schemaVersion)}`);
  assertString(doc.seedVersion, 'seedVersion');
  if (!Array.isArray(doc.rules)) fail('rules', 'expected array');
  if (doc.rules.length === 0) fail('rules', 'expected at least one rule');
  const seenIds = new Set<string>();
  doc.rules.forEach((rule, index) => validateRule(rule, index, seenIds));
  return doc as unknown as SeedDocument;
}
