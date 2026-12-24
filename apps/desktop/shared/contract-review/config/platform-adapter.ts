/**
 * 合同审核 P0 · 平台配置 wire（snake_case）→ 内部领域（camelCase）唯一转换点。
 *
 * 纪律（W0 冻结 §2.2 / B17）：
 * - 所有 wire 字段名/枚举只允许出现在本文件；domain/config 类型全部内部 camelCase。
 * - templates/clauses/locked_clauses/fillable_fields 保持输入顺序，绝不重排。
 * - 受限模板（forbidden/missing）不保留 documentName/clauses/数组，counts 缺省 0；
 *   version/comparisonEnabled 可内部保留，但 configSummary/UI/结果包/导出不展示。
 * - ok 模板缺/非法 comparison_enabled → comparisonEnabled:null（严禁 coercion 为 false）；
 *   缺必填项记 diagnostic，供 W3/W4 判 template_invalid / clauses_invalid。
 * - 必填块非法抛可读错误（不包含/不展示服务端 message）。
 * - 未知字段忽略；未知枚举跳过规则/业务线并记 diagnostic，不猜测映射。
 */
import type {
  BusinessLine,
  LockedClause,
  NegotiationTier,
  OurRole,
  ReviewCategory,
  Severity,
  TemplateAccess,
  TemplateClause,
  TemplateModel,
  FillableField,
} from '../domain.js';
import type {
  BootstrapContractSlice,
  ConfigSummary,
  ConfigSummaryTemplate,
  LawLibraryPointer,
  NegotiationScale,
  NormalizedCompany,
  NormalizedConfigDiagnostic,
  NormalizedContractConfig,
  NormalizedKnowledge,
  NormalizedReviewRule,
  NormalizedRole,
} from '../types-config.js';

const REVIEW_CATEGORIES: ReadonlySet<ReviewCategory> = new Set([
  'general',
  'parties',
  'scope',
  'payment',
  'delivery',
  'change',
  'ip_confidentiality',
  'breach',
  'dispute',
  'attachments',
  'negotiation',
  'bim_special',
  'software_special',
  'procurement_special',
]);

const SEVERITIES: ReadonlySet<Severity> = new Set(['high', 'medium', 'low']);
const NEGOTIATION_TIERS: ReadonlySet<NegotiationTier> = new Set([
  'must_hold',
  'priority',
  'concede',
  'legal_confirm',
]);
const OUR_ROLES: ReadonlySet<OurRole> = new Set(['party_a', 'party_b']);
const NEGOTIATION_SCALES: ReadonlySet<NegotiationScale> = new Set(['lenient', 'balanced', 'strict']);
const BUSINESS_LINES: ReadonlySet<BusinessLine> = new Set([
  'bim',
  'software',
  'procurement',
  'subcontract',
  'other',
]);
const TEMPLATE_ACCESSES: ReadonlySet<TemplateAccess> = new Set(['ok', 'forbidden', 'missing']);

const KNOWN_TOP_LEVEL_KEYS = new Set([
  'config_version',
  'updated_at',
  'published_at',
  'published_by',
  'company',
  'role',
  'business_lines',
  'templates',
  'review_rules',
  'checklist_name',
  'knowledge',
  'law_library',
  'warnings',
  'template_forbidden_count',
]);

const KNOWN_COMPANY_KEYS = new Set([
  'legal_name',
  'aliases',
  'unified_social_credit_code',
  'registered_address',
  'legal_representative',
  'contact_name',
  'contact_title',
  'contact_email',
]);

const KNOWN_ROLE_KEYS = new Set(['default_our_role', 'negotiation_scale', 'escalation_targets']);
const KNOWN_KNOWLEDGE_KEYS = new Set([
  'dataset_ids',
  'datasets',
  'missing_dataset_count',
  'top_k',
  'similarity_threshold',
]);
const KNOWN_LAW_LIBRARY_KEYS = new Set(['id', 'version', 'updated_at', 'checksum', 'entry_count']);
const KNOWN_TEMPLATE_KEYS = new Set([
  'template_id',
  'template_access',
  'version',
  'comparison_enabled',
  'dataset_id',
  'document_id',
  'document_name',
  'clauses',
  'locked_clauses',
  'fillable_fields',
  'locked_clause_count',
  'fillable_field_count',
]);

/** 必填块非法时的可读错误；只描述本地字段问题，不携带服务端 message。 */
export class ContractConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractConfigValidationError';
  }
}

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown, max = 4096): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

function optionalString(value: unknown, max = 4096): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function requireString(rec: Rec, key: string, path: string, max = 4096): string {
  const value = asString(rec[key], max);
  if (value === undefined) throw new ContractConfigValidationError(`${path} 缺失或格式无效`);
  return value;
}

function nonNegativeInt(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function requireRecord(rec: Rec, key: string, path: string): Rec {
  const value = rec[key];
  if (!isRecord(value)) throw new ContractConfigValidationError(`${path} 缺失或格式无效`);
  return value;
}

function pushDiag(
  diagnostics: NormalizedConfigDiagnostic[],
  diag: NormalizedConfigDiagnostic,
): void {
  diagnostics.push(diag);
}

function parseCompany(raw: Rec, diagnostics: NormalizedConfigDiagnostic[]): NormalizedCompany {
  const company = requireRecord(raw, 'company', 'company');
  for (const key of Object.keys(company)) {
    if (!KNOWN_COMPANY_KEYS.has(key)) {
      pushDiag(diagnostics, { code: 'unknown_field_ignored', path: `company.${key}` });
    }
  }
  const legalName = company.legal_name;
  if (typeof legalName !== 'string' || legalName.trim().length === 0 || legalName.length > 200) {
    throw new ContractConfigValidationError('company.legal_name 缺失、为空或超过 200 字符');
  }
  const aliasesRaw = company.aliases;
  if (aliasesRaw !== undefined && !Array.isArray(aliasesRaw)) {
    pushDiag(diagnostics, { code: 'invalid_company', path: 'company.aliases', detail: '非数组按空处理' });
  }
  const aliases = Array.isArray(aliasesRaw)
    ? aliasesRaw.filter((item): item is string => typeof item === 'string' && item.length > 0)
      .map((item) => item.slice(0, 200))
    : [];
  return {
    legalName,
    aliases,
    unifiedSocialCreditCode: optionalString(company.unified_social_credit_code, 64),
    registeredAddress: optionalString(company.registered_address, 500),
    legalRepresentative: optionalString(company.legal_representative, 200),
    contactName: optionalString(company.contact_name, 200),
    contactTitle: optionalString(company.contact_title, 200),
    contactEmail: optionalString(company.contact_email, 320),
  };
}

function parseRole(raw: Rec, diagnostics: NormalizedConfigDiagnostic[]): NormalizedRole {
  const role = requireRecord(raw, 'role', 'role');
  for (const key of Object.keys(role)) {
    if (!KNOWN_ROLE_KEYS.has(key)) {
      pushDiag(diagnostics, { code: 'unknown_field_ignored', path: `role.${key}` });
    }
  }
  let defaultOurRole: OurRole = 'party_b';
  const roleRaw = role.default_our_role;
  if (roleRaw !== undefined) {
    if (typeof roleRaw === 'string' && OUR_ROLES.has(roleRaw as OurRole)) {
      defaultOurRole = roleRaw as OurRole;
    } else {
      pushDiag(diagnostics, { code: 'unknown_role', path: 'role.default_our_role' });
    }
  }
  let negotiationScale: NegotiationScale = 'balanced';
  const scaleRaw = role.negotiation_scale;
  if (scaleRaw !== undefined) {
    if (typeof scaleRaw === 'string' && NEGOTIATION_SCALES.has(scaleRaw as NegotiationScale)) {
      negotiationScale = scaleRaw as NegotiationScale;
    } else {
      pushDiag(diagnostics, { code: 'unknown_role', path: 'role.negotiation_scale' });
    }
  }
  const targetsRaw = role.escalation_targets;
  const escalationTargets: NormalizedRole['escalationTargets'] = [];
  if (Array.isArray(targetsRaw)) {
    for (const item of targetsRaw) {
      if (!isRecord(item)) continue;
      const department = typeof item.department === 'string' ? item.department.slice(0, 200) : '';
      const name = typeof item.name === 'string' ? item.name.slice(0, 200) : '';
      if (department || name) escalationTargets.push({ department, name });
    }
  }
  return { defaultOurRole, negotiationScale, escalationTargets };
}

function parseBusinessLines(raw: Rec, diagnostics: NormalizedConfigDiagnostic[]): BusinessLine[] {
  const value = raw.business_lines;
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ContractConfigValidationError('business_lines 必须是数组');
  const out: BusinessLine[] = [];
  value.forEach((item, index) => {
    if (typeof item === 'string' && BUSINESS_LINES.has(item as BusinessLine)) {
      const line = item as BusinessLine;
      if (!out.includes(line)) out.push(line);
    } else {
      pushDiag(diagnostics, {
        code: 'unknown_business_line',
        path: `business_lines[${index}]`,
      });
    }
  });
  return out.slice(0, 5);
}

function parseTemplateClauses(value: unknown): { clauses: TemplateClause[]; invalid: boolean } {
  if (!Array.isArray(value)) return { clauses: [], invalid: true };
  const out: TemplateClause[] = [];
  let invalid = false;
  for (const item of value) {
    if (!isRecord(item)) { invalid = true; continue; }
    const clauseNo = typeof item.clause_no === 'number' && Number.isFinite(item.clause_no)
      ? Math.trunc(item.clause_no)
      : Number(item.clause_no);
    if (!Number.isFinite(clauseNo)) { invalid = true; continue; }
    // B4：clause 必填布尔/数组缺失或类型非法一律记结构非法（绝不默认 false/[] 后判 evaluated）。
    if (typeof item.text !== 'string' || item.text.trim().length === 0) invalid = true;
    if (typeof item.locked !== 'boolean') invalid = true;
    if (typeof item.fillable !== 'boolean') invalid = true;
    if (!Array.isArray(item.fillable_fields)
      || item.fillable_fields.some((field) => typeof field !== 'string')) invalid = true;
    out.push({
      clauseNo,
      text: typeof item.text === 'string' ? item.text : '',
      locked: item.locked === true,
      fillable: item.fillable === true,
      fillableFields: Array.isArray(item.fillable_fields)
        ? item.fillable_fields.filter((field): field is string => typeof field === 'string')
        : [],
    });
  }
  return { clauses: out, invalid };
}

function parseLockedClauses(value: unknown): { lockedClauses: LockedClause[]; invalid: boolean } {
  if (!Array.isArray(value)) return { lockedClauses: [], invalid: true };
  const out: LockedClause[] = [];
  let invalid = false;
  for (const item of value) {
    if (!isRecord(item)) { invalid = true; continue; }
    const clauseNo = typeof item.clause_no === 'number'
      ? Math.trunc(item.clause_no)
      : Number(item.clause_no);
    if (!Number.isFinite(clauseNo)) { invalid = true; continue; }
    if (item.title !== undefined && typeof item.title !== 'string') invalid = true;
    if (item.excerpt !== undefined && typeof item.excerpt !== 'string') invalid = true;
    out.push({
      clauseNo,
      ...(typeof item.title === 'string' ? { title: item.title } : {}),
      ...(typeof item.excerpt === 'string' ? { excerpt: item.excerpt } : {}),
    });
  }
  return { lockedClauses: out, invalid };
}

function parseFillableFields(value: unknown): { fillableFields: FillableField[]; invalid: boolean } {
  if (!Array.isArray(value)) return { fillableFields: [], invalid: true };
  const out: FillableField[] = [];
  let invalid = false;
  for (const item of value) {
    if (!isRecord(item)) { invalid = true; continue; }
    const key = asString(item.key, 200);
    if (!key) { invalid = true; continue; }
    if (item.label !== undefined && typeof item.label !== 'string') invalid = true;
    if (item.group !== undefined && typeof item.group !== 'string') invalid = true;
    if (item.required !== undefined && typeof item.required !== 'boolean') invalid = true;
    const clauseNo = typeof item.clause_no === 'number'
      ? Math.trunc(item.clause_no)
      : Number(item.clause_no);
    if (item.clause_no !== undefined && !Number.isFinite(clauseNo)) invalid = true;
    out.push({
      key,
      label: typeof item.label === 'string' ? item.label : key,
      clauseNo: Number.isFinite(clauseNo) ? clauseNo : 0,
      ...(typeof item.group === 'string' ? { group: item.group } : {}),
      required: item.required !== false,
    });
  }
  return { fillableFields: out, invalid };
}

/**
 * 单个 wire 模板 → TemplateModel（含容错诊断）。
 * 保留输入顺序；不把 wire 的 dataset_id/document_id 带入内部模型（domain 无此字段）。
 */
export function parseTemplateWire(
  raw: unknown,
  basePath = 'templates[0]',
): { template: TemplateModel | null; diagnostics: NormalizedConfigDiagnostic[] } {
  const diagnostics: NormalizedConfigDiagnostic[] = [];
  if (!isRecord(raw)) {
    pushDiag(diagnostics, { code: 'template_invalid', path: basePath, detail: '模板不是对象' });
    return { template: null, diagnostics };
  }
  for (const key of Object.keys(raw)) {
    if (!KNOWN_TEMPLATE_KEYS.has(key)) {
      pushDiag(diagnostics, { code: 'unknown_field_ignored', path: `${basePath}.${key}` });
    }
  }
  const accessRaw = raw.template_access;
  if (typeof accessRaw !== 'string' || !TEMPLATE_ACCESSES.has(accessRaw as TemplateAccess)) {
    pushDiag(diagnostics, { code: 'template_invalid', path: `${basePath}.template_access` });
    return { template: null, diagnostics };
  }
  const templateAccess = accessRaw as TemplateAccess;
  const templateId = asString(raw.template_id, 200);
  const version = asString(raw.version, 64);

  if (templateAccess === 'forbidden' || templateAccess === 'missing') {
    // 受限态只保留 templateId/templateAccess/counts；version/comparison_enabled 内部可留，
    // 但不保留 documentName/clauses/数组。
    const comparisonEnabled = typeof raw.comparison_enabled === 'boolean'
      ? raw.comparison_enabled
      : true;
    const template: TemplateModel = {
      ...(templateId ? { templateId } : {}),
      ...(version ? { version } : {}),
      comparisonEnabled,
      templateAccess,
      lockedClauseCount: nonNegativeInt(raw.locked_clause_count, 0),
      fillableFieldCount: nonNegativeInt(raw.fillable_field_count, 0),
      clauses: [],
      lockedClauses: [],
      fillableFields: [],
    };
    return { template, diagnostics };
  }

  // ok：必填 template_id / version / comparison_enabled 缺失或非法 → 记 template_invalid；
  // comparison_enabled 非合法 boolean 一律 null（不得 coercion 为 false）。
  if (!templateId) {
    pushDiag(diagnostics, { code: 'template_invalid', path: `${basePath}.template_id` });
  }
  if (!version) {
    pushDiag(diagnostics, { code: 'template_invalid', path: `${basePath}.version` });
  }
  let comparisonEnabled: boolean | null;
  if (typeof raw.comparison_enabled === 'boolean') {
    comparisonEnabled = raw.comparison_enabled;
  } else {
    comparisonEnabled = null;
    pushDiag(diagnostics, {
      code: 'template_invalid',
      path: `${basePath}.comparison_enabled`,
      detail: '缺失或非法，禁止按 false 处理',
    });
  }
  let structureInvalid = false;
  let clauses: TemplateClause[] = [];
  if (raw.clauses === undefined || !Array.isArray(raw.clauses)) {
    pushDiag(diagnostics, { code: 'template_clauses_invalid', path: `${basePath}.clauses` });
    structureInvalid = true;
  } else {
    const parsedClauses = parseTemplateClauses(raw.clauses);
    clauses = parsedClauses.clauses;
    if (parsedClauses.invalid || clauses.length !== raw.clauses.length) {
      pushDiag(diagnostics, { code: 'template_clauses_invalid', path: `${basePath}.clauses` });
      structureInvalid = true;
    }
  }
  const parsedLocked = parseLockedClauses(raw.locked_clauses);
  if (parsedLocked.invalid) {
    pushDiag(diagnostics, { code: 'template_clauses_invalid', path: `${basePath}.locked_clauses` });
    structureInvalid = true;
  }
  const parsedFillable = parseFillableFields(raw.fillable_fields);
  if (parsedFillable.invalid) {
    pushDiag(diagnostics, { code: 'template_clauses_invalid', path: `${basePath}.fillable_fields` });
    structureInvalid = true;
  }
  const lockedClauses = parsedLocked.lockedClauses;
  const fillableFields = parsedFillable.fillableFields;
  const template: TemplateModel = {
    ...(templateId ? { templateId } : {}),
    ...(version ? { version } : {}),
    ...(typeof raw.document_name === 'string' ? { documentName: raw.document_name } : {}),
    comparisonEnabled,
    templateAccess,
    lockedClauseCount: lockedClauses.length,
    fillableFieldCount: fillableFields.length,
    clauses,
    lockedClauses,
    fillableFields,
    ...(structureInvalid ? { structureInvalid: true } : {}),
  };
  return { template, diagnostics };
}

function parseTemplates(raw: Rec, diagnostics: NormalizedConfigDiagnostic[]): TemplateModel[] {
  const value = raw.templates;
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ContractConfigValidationError('templates 必须是数组');
  if (value.length === 0) return [];
  if (value.length > 1) {
    pushDiag(diagnostics, {
      code: 'unknown_field_ignored',
      path: 'templates[1..]',
      detail: 'P0 只消费 templates[0]',
    });
  }
  const parsed = parseTemplateWire(value[0], 'templates[0]');
  diagnostics.push(...parsed.diagnostics);
  return parsed.template ? [parsed.template] : [];
}

function parseReviewRules(raw: Rec, diagnostics: NormalizedConfigDiagnostic[]): NormalizedReviewRule[] {
  const value = raw.review_rules;
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ContractConfigValidationError('review_rules 必须是数组');
  const out: NormalizedReviewRule[] = [];
  value.forEach((item, index) => {
    const path = `review_rules[${index}]`;
    if (!isRecord(item)) {
      pushDiag(diagnostics, { code: 'invalid_rule', path });
      return;
    }
    const id = asString(item.id, 200);
    if (!id) {
      pushDiag(diagnostics, { code: 'invalid_rule', path: `${path}.id` });
      return;
    }
    const categoryRaw = item.category;
    if (typeof categoryRaw !== 'string' || !REVIEW_CATEGORIES.has(categoryRaw as ReviewCategory)) {
      pushDiag(diagnostics, {
        code: typeof categoryRaw === 'string' ? 'unknown_rule_category' : 'invalid_rule',
        path: `${path}.category`,
        ruleId: id,
      });
      return;
    }
    const severityRaw = item.severity;
    if (typeof severityRaw !== 'string' || !SEVERITIES.has(severityRaw as Severity)) {
      pushDiag(diagnostics, {
        code: typeof severityRaw === 'string' ? 'unknown_rule_severity' : 'invalid_rule',
        path: `${path}.severity`,
        ruleId: id,
      });
      return;
    }
    if (typeof item.title !== 'string') {
      pushDiag(diagnostics, { code: 'invalid_rule', path: `${path}.title`, ruleId: id });
      return;
    }
    let defaultTier: NegotiationTier = 'priority';
    if (item.default_tier !== undefined && item.default_tier !== null && item.default_tier !== '') {
      if (typeof item.default_tier === 'string'
        && NEGOTIATION_TIERS.has(item.default_tier as NegotiationTier)) {
        defaultTier = item.default_tier as NegotiationTier;
      } else {
        pushDiag(diagnostics, {
          code: 'unknown_rule_tier',
          path: `${path}.default_tier`,
          ruleId: id,
        });
        return;
      }
    }
    const revisions = item.revisions;
    if (!isRecord(revisions)
      || typeof revisions.a !== 'string'
      || typeof revisions.b !== 'string'
      || typeof revisions.c !== 'string') {
      pushDiag(diagnostics, { code: 'invalid_rule', path: `${path}.revisions`, ruleId: id });
      return;
    }
    const checkpoints = Array.isArray(item.checkpoints)
      ? item.checkpoints.filter((cp): cp is string => typeof cp === 'string' && cp.length > 0)
      : [];
    if (!Array.isArray(item.checkpoints)) {
      pushDiag(diagnostics, {
        code: 'invalid_rule',
        path: `${path}.checkpoints`,
        ruleId: id,
        detail: '缺失按空处理',
      });
    }
    out.push({
      id,
      category: categoryRaw as ReviewCategory,
      title: item.title,
      severity: severityRaw as Severity,
      enabled: item.enabled !== false,
      checkpoints,
      tiers: ['must_hold', 'priority', 'concede'],
      defaultTier,
      revisions: { a: revisions.a, b: revisions.b, c: revisions.c },
      basis: typeof item.basis === 'string' ? item.basis : '',
    });
  });
  return out;
}

function parseKnowledge(raw: Rec, diagnostics: NormalizedConfigDiagnostic[]): NormalizedKnowledge {
  const value = raw.knowledge;
  if (value !== undefined && !isRecord(value)) {
    throw new ContractConfigValidationError('knowledge 必须是对象');
  }
  const knowledge = isRecord(value) ? value : {};
  for (const key of Object.keys(knowledge)) {
    if (!KNOWN_KNOWLEDGE_KEYS.has(key)) {
      pushDiag(diagnostics, { code: 'unknown_field_ignored', path: `knowledge.${key}` });
    }
  }
  const datasetIds = Array.isArray(knowledge.dataset_ids)
    ? knowledge.dataset_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  let datasets: NormalizedKnowledge['datasets'] = [];
  if (knowledge.datasets !== undefined && !Array.isArray(knowledge.datasets)) {
    pushDiag(diagnostics, { code: 'missing_field', path: 'knowledge.datasets', detail: '非数组按空处理' });
  }
  if (Array.isArray(knowledge.datasets)) {
    datasets = [];
    for (const item of knowledge.datasets) {
      if (!isRecord(item)) continue;
      const id = asString(item.id, 200);
      const name = asString(item.name, 512);
      if (!id || !name) continue;
      datasets.push({ id, name, docCount: nonNegativeInt(item.doc_count, 0) });
    }
  }
  let topK = 8;
  if (knowledge.top_k !== undefined) {
    const n = Number(knowledge.top_k);
    if (Number.isFinite(n)) {
      const clamped = Math.min(20, Math.max(1, Math.floor(n)));
      if (clamped !== n) {
        pushDiag(diagnostics, {
          code: 'missing_field',
          path: 'knowledge.top_k',
          detail: '超出 1..20，已钳制',
        });
      }
      topK = clamped;
    } else {
      pushDiag(diagnostics, { code: 'missing_field', path: 'knowledge.top_k', detail: '非法按默认 8' });
    }
  }
  let similarityThreshold = 0.55;
  if (knowledge.similarity_threshold !== undefined) {
    const n = Number(knowledge.similarity_threshold);
    if (Number.isFinite(n)) {
      const clamped = Math.min(0.75, Math.max(0.4, n));
      if (clamped !== n) {
        pushDiag(diagnostics, {
          code: 'missing_field',
          path: 'knowledge.similarity_threshold',
          detail: '超出 0.40..0.75，已钳制',
        });
      }
      similarityThreshold = clamped;
    } else {
      pushDiag(diagnostics, {
        code: 'missing_field',
        path: 'knowledge.similarity_threshold',
        detail: '非法按默认 0.55',
      });
    }
  }
  return {
    datasetIds,
    datasets,
    missingDatasetCount: nonNegativeInt(knowledge.missing_dataset_count, 0),
    datasetIdsEmptySemantics: 'none',
    topK,
    similarityThreshold,
  };
}

function parseLawLibrary(raw: Rec, diagnostics: NormalizedConfigDiagnostic[]): LawLibraryPointer {
  const value = raw.law_library;
  if (value !== undefined && !isRecord(value)) {
    throw new ContractConfigValidationError('law_library 必须是对象');
  }
  const law = isRecord(value) ? value : {};
  if (!isRecord(value)) {
    pushDiag(diagnostics, { code: 'missing_field', path: 'law_library', detail: '缺失按空指针，使用本地快照' });
  }
  for (const key of Object.keys(law)) {
    if (!KNOWN_LAW_LIBRARY_KEYS.has(key)) {
      pushDiag(diagnostics, { code: 'unknown_field_ignored', path: `law_library.${key}` });
    }
  }
  const id = optionalString(law.id, 128);
  const version = optionalString(law.version, 64);
  const updatedAt = optionalString(law.updated_at, 64);
  const checksum = optionalString(law.checksum, 128);
  const entryCount = nonNegativeInt(law.entry_count, 0);
  if (id && id !== 'prc-contract-law') {
    pushDiag(diagnostics, {
      code: 'law_library_id_mismatch',
      path: 'law_library.id',
      detail: '期望 prc-contract-law',
    });
  }
  for (const [key, present] of [
    ['id', Boolean(id)],
    ['version', Boolean(version)],
    ['checksum', Boolean(checksum)],
  ] as const) {
    if (!present) {
      pushDiag(diagnostics, { code: 'missing_field', path: `law_library.${key}` });
    }
  }
  return { id, version, updatedAt, checksum, entryCount };
}

/**
 * 已发布配置 `data`（wire snake_case）→ NormalizedContractConfig。
 * 必填块（config_version / 元数据 / company / role / 容器形状）非法时抛
 * ContractConfigValidationError（人类可读，不含服务端 message）。
 */
export function adaptContractConfig(input: unknown): NormalizedContractConfig {
  if (!isRecord(input)) {
    throw new ContractConfigValidationError('企业配置响应格式无效');
  }
  const diagnostics: NormalizedConfigDiagnostic[] = [];
  for (const key of Object.keys(input)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(key)) {
      pushDiag(diagnostics, { code: 'unknown_field_ignored', path: key });
    }
  }
  const configVersionRaw = input.config_version;
  if (typeof configVersionRaw !== 'number'
    || !Number.isFinite(configVersionRaw)
    || !Number.isInteger(configVersionRaw)
    || configVersionRaw < 1) {
    throw new ContractConfigValidationError('config_version 缺失或不是 >=1 的整数');
  }
  const configVersion = configVersionRaw;
  const updatedAt = requireString(input, 'updated_at', 'updated_at', 64);
  const publishedAt = requireString(input, 'published_at', 'published_at', 64);
  const publishedByRaw = requireRecord(input, 'published_by', 'published_by');
  const publishedById = requireString(publishedByRaw, 'id', 'published_by.id', 128);
  const publishedByDisplayName = requireString(
    publishedByRaw,
    'display_name',
    'published_by.display_name',
    255,
  );

  const company = parseCompany(input, diagnostics);
  const role = parseRole(input, diagnostics);
  const businessLines = parseBusinessLines(input, diagnostics);
  const templates = parseTemplates(input, diagnostics);
  const reviewRules = parseReviewRules(input, diagnostics);
  const knowledge = parseKnowledge(input, diagnostics);
  const lawLibrary = parseLawLibrary(input, diagnostics);

  const checklistRaw = input.checklist_name;
  const checklistName = typeof checklistRaw === 'string'
    && checklistRaw.trim().length > 0
    && checklistRaw.trim().length <= 100
    ? checklistRaw.trim()
    : '企业审查清单';
  if (checklistRaw !== undefined && checklistName === '企业审查清单' && checklistRaw !== '企业审查清单') {
    pushDiag(diagnostics, {
      code: 'missing_field',
      path: 'checklist_name',
      detail: '为空/超长，按默认企业审查清单',
    });
  }

  const warnings = Array.isArray(input.warnings)
    ? input.warnings.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  const templateForbiddenCount = nonNegativeInt(input.template_forbidden_count, 0);

  return {
    configVersion,
    updatedAt,
    publishedAt,
    publishedBy: { id: publishedById, displayName: publishedByDisplayName },
    company,
    role,
    businessLines,
    templates,
    reviewRules,
    checklistName,
    knowledge,
    lawLibrary,
    warnings,
    templateForbiddenCount,
    diagnostics,
  };
}

/** 缓存读取时的结构校验：不符合 normalized 形状即视为损坏缓存丢弃。 */
export function isNormalizedContractConfig(value: unknown): value is NormalizedContractConfig {
  if (!isRecord(value)) return false;
  if (typeof value.configVersion !== 'number' || !Number.isInteger(value.configVersion) || value.configVersion < 1) {
    return false;
  }
  if (typeof value.updatedAt !== 'string' || typeof value.publishedAt !== 'string') return false;
  if (!isRecord(value.publishedBy)
    || typeof value.publishedBy.id !== 'string'
    || typeof value.publishedBy.displayName !== 'string') return false;
  if (!isRecord(value.company) || typeof value.company.legalName !== 'string') return false;
  if (!Array.isArray(value.company.aliases)) return false;
  if (!isRecord(value.role)
    || typeof value.role.defaultOurRole !== 'string'
    || typeof value.role.negotiationScale !== 'string'
    || !Array.isArray(value.role.escalationTargets)) return false;
  if (!Array.isArray(value.businessLines) || value.businessLines.some((line) => typeof line !== 'string')) return false;
  if (!Array.isArray(value.templates)) return false;
  for (const template of value.templates) {
    if (!isRecord(template)) return false;
    if (typeof template.templateAccess !== 'string') return false;
    if (typeof template.lockedClauseCount !== 'number' || typeof template.fillableFieldCount !== 'number') return false;
    if (!Array.isArray(template.clauses) || !Array.isArray(template.lockedClauses) || !Array.isArray(template.fillableFields)) return false;
  }
  if (!Array.isArray(value.reviewRules)) return false;
  for (const rule of value.reviewRules) {
    if (!isRecord(rule)
      || typeof rule.id !== 'string'
      || typeof rule.category !== 'string'
      || typeof rule.title !== 'string'
      || typeof rule.severity !== 'string'
      || typeof rule.enabled !== 'boolean'
      || !Array.isArray(rule.checkpoints)
      || !Array.isArray(rule.tiers)
      || typeof rule.defaultTier !== 'string'
      || !isRecord(rule.revisions)
      || typeof rule.revisions.a !== 'string'
      || typeof rule.revisions.b !== 'string'
      || typeof rule.revisions.c !== 'string') return false;
  }
  if (typeof value.checklistName !== 'string') return false;
  if (!isRecord(value.knowledge)
    || !Array.isArray(value.knowledge.datasetIds)
    || !Array.isArray(value.knowledge.datasets)
    || typeof value.knowledge.missingDatasetCount !== 'number'
    || value.knowledge.datasetIdsEmptySemantics !== 'none'
    || typeof value.knowledge.topK !== 'number'
    || typeof value.knowledge.similarityThreshold !== 'number') return false;
  if (!isRecord(value.lawLibrary)
    || typeof value.lawLibrary.id !== 'string'
    || typeof value.lawLibrary.version !== 'string'
    || typeof value.lawLibrary.updatedAt !== 'string'
    || typeof value.lawLibrary.checksum !== 'string'
    || typeof value.lawLibrary.entryCount !== 'number') return false;
  if (!Array.isArray(value.warnings) || typeof value.templateForbiddenCount !== 'number') return false;
  if (!Array.isArray(value.diagnostics)) return false;
  return true;
}

/**
 * bootstrap wire 解析（N1/B17）：tenant.features.contractReview /
 * tenant.app_configs.contract_review / tenant.partial / roles → 内部 camelCase 切片。
 * 所有 wire snake_case 字段名只允许出现在本 adapter 文件。
 */
export function parseBootstrapContractSlice(
  tenantRaw: unknown,
  roles: readonly string[],
): BootstrapContractSlice {
  const tenant = isRecord(tenantRaw) ? tenantRaw : {};
  const features = isRecord(tenant.features) ? tenant.features : {};
  const appConfigs = isRecord(tenant.app_configs) ? tenant.app_configs : null;
  let appConfig: BootstrapContractSlice['appConfig'];
  if (!appConfigs || !Object.prototype.hasOwnProperty.call(appConfigs, 'contract_review')) {
    appConfig = undefined;
  } else {
    const raw = appConfigs.contract_review;
    if (!isRecord(raw)) {
      appConfig = null;
    } else if (raw.status === 'none') {
      appConfig = { status: 'none' };
    } else if (raw.status === 'published') {
      const version = Number(raw.config_version);
      const updatedAt = typeof raw.updated_at === 'string'
        && raw.updated_at.length > 0
        && raw.updated_at.length <= 64
        ? raw.updated_at
        : undefined;
      if (Number.isInteger(version) && version >= 1 && updatedAt) {
        appConfig = { status: 'published', configVersion: version, updatedAt };
      } else {
        appConfig = null;
      }
    } else {
      appConfig = null;
    }
  }
  return {
    featureEnabled: features.contractReview === true,
    ...(appConfig !== undefined ? { appConfig } : {}),
    partial: tenant.partial === true,
    roles: roles.filter((role): role is string => typeof role === 'string'),
  };
}

/** canonical 内置配置（pin builtin 用；不伪造企业字段）。 */
export function createBuiltinConfig(lawLibrary?: LawLibraryPointer): NormalizedContractConfig {
  return {
    configVersion: 0,
    updatedAt: '',
    publishedAt: '',
    publishedBy: { id: '', displayName: '' },
    company: {
      legalName: '',
      aliases: [],
      unifiedSocialCreditCode: '',
      registeredAddress: '',
      legalRepresentative: '',
      contactName: '',
      contactTitle: '',
      contactEmail: '',
    },
    role: { defaultOurRole: 'party_b', negotiationScale: 'balanced', escalationTargets: [] },
    businessLines: [],
    templates: [],
    reviewRules: [],
    checklistName: '通用内置清单',
    knowledge: {
      datasetIds: [],
      datasets: [],
      missingDatasetCount: 0,
      datasetIdsEmptySemantics: 'none',
      topK: 8,
      similarityThreshold: 0.55,
    },
    lawLibrary: lawLibrary ?? {
      id: '',
      version: '',
      updatedAt: '',
      checksum: '',
      entryCount: 0,
    },
    warnings: [],
    templateForbiddenCount: 0,
    diagnostics: [],
  };
}

function summarizeTemplate(config: NormalizedContractConfig): ConfigSummaryTemplate | null {
  const template = config.templates[0];
  if (!template) return null;
  const base: ConfigSummaryTemplate = {
    ...(template.templateId ? { templateId: template.templateId } : {}),
    templateAccess: template.templateAccess,
    lockedCount: template.lockedClauseCount,
    fillableCount: template.fillableFieldCount,
  };
  if (template.templateAccess === 'ok') {
    if (template.version) base.version = template.version;
    if (template.documentName) base.documentName = template.documentName;
    // additive：合法 boolean 才透出；null（wire 缺失/非法）不 coercion 为 false。
    if (typeof template.comparisonEnabled === 'boolean') base.comparisonEnabled = template.comparisonEnabled;
  }
  // forbidden/missing：仅 templateId/templateAccess/lockedCount/fillableCount，绝无 version/documentName。
  return base;
}

/** R2：脱敏配置摘要（无 etag/票/规则全文/clauses 原文/调试字段）。 */
export function buildConfigSummary(
  config: NormalizedContractConfig | null,
  source: 'enterprise' | 'builtin',
): ConfigSummary {
  if (!config || source === 'builtin') {
    return {
      source: 'builtin',
      configVersion: null,
      checklistLabel: '通用内置清单',
      company: {},
      role: { defaultOurRole: 'party_b' },
      businessLines: [],
      template: null,
    };
  }
  return {
    source: 'enterprise',
    configVersion: config.configVersion,
    checklistLabel: config.checklistName.trim() || '企业审查清单',
    company: {
      ...(config.company.legalName ? { legalName: config.company.legalName } : {}),
      ...(config.company.aliases.length > 0 ? { aliases: [...config.company.aliases] } : {}),
    },
    role: {
      defaultOurRole: config.role.defaultOurRole,
      negotiationScale: config.role.negotiationScale,
    },
    businessLines: [...config.businessLines],
    template: summarizeTemplate(config),
  };
}
