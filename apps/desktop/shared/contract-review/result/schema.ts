/**
 * 审查结果包 v2 运行时校验/归一化（spec §3.3.1/§3.3.2）。
 *
 * - v2：严格校验必填字段/枚举/证据（evidence 不得丢失或非法），未知附加字段保留；
 * - 旧格式（无 schemaVersion 或 v1 riskFindings/comparisons）：不抛错，返回 legacy 给旧视图；
 * - 非法 v2：返回 { kind:'invalid', error }（人类可读，不吐 stack/JSON）。
 */
import type {
  Anchor,
  BusinessLine,
  ContractElements,
  ContractType,
  EvidenceRef,
  FallbackTier,
  KnowledgeStatus,
  LawLibraryStatus,
  LegalBasisRef,
  NegotiationTier,
  OurRole,
  ReviewCategory,
  ReviewItem,
  ReviewResultPackage,
  Severity,
  TemplateCheckSummary,
} from '../domain.js';

export const RESULT_SCHEMA_VERSION = 2 as const;

export interface ReviewPackageV2ParseResult {
  kind: 'v2';
  package: ReviewResultPackage;
  warnings: string[];
}
export interface ReviewPackageLegacyParseResult {
  kind: 'legacy';
  findings: unknown[];
  report: unknown;
}
export interface ReviewPackageInvalidParseResult {
  kind: 'invalid';
  error: string;
}
export type ReviewPackageParseResult =
  | ReviewPackageV2ParseResult
  | ReviewPackageLegacyParseResult
  | ReviewPackageInvalidParseResult;

const SEVERITIES = new Set(['high', 'medium', 'low']);
const TIERS = new Set(['must_hold', 'priority', 'concede', 'legal_confirm']);
const FALLBACK_TIERS = new Set(['must_hold', 'priority', 'concede']);
const CATEGORIES = new Set([
  'general', 'parties', 'scope', 'payment', 'delivery', 'change', 'ip_confidentiality',
  'breach', 'dispute', 'attachments', 'negotiation', 'bim_special', 'software_special',
  'procurement_special',
]);
const CONTRACT_TYPES = new Set(['bim', 'software', 'procurement', 'subcontract', 'nda', 'service', 'sales', 'lease', 'other']);
const BUSINESS_LINES = new Set(['bim', 'software', 'procurement', 'subcontract', 'other']);
const ROLES = new Set(['party_a', 'party_b']);
const SOURCES = new Set(['deterministic', 'llm', 'deterministic+llm']);
const TEMPLATE_ACCESSES = new Set(['ok', 'forbidden', 'missing']);
const TEMPLATE_CHECK_ACCESSES = new Set(['ok', 'forbidden', 'missing', 'none']);
const TEMPLATE_STATUSES = new Set(['evaluated', 'skipped', 'unavailable']);
const TEMPLATE_REASONS = new Set([
  'no_template', 'comparison_disabled', 'template_forbidden', 'template_missing',
  'rule_missing', 'template_invalid', 'clauses_invalid',
]);
const KNOWLEDGE_DEGRADED = new Set([
  'not_configured', 'no_binding', 'no_accessible_dataset', 'offline', 'auth_required', 'retrieval_failed',
]);
const LAW_SOURCES = new Set(['platform', 'cache', 'bundled', 'none']);

class ValidationError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new ValidationError(`${path}: ${message}`);
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) fail(path, '必须是对象');
  return value;
}

function requireString(value: unknown, path: string, opts: { allowEmpty?: boolean } = {}): string {
  if (typeof value !== 'string') fail(path, '必须是字符串');
  if (!opts.allowEmpty && value.trim().length === 0) fail(path, '不能为空');
  return value;
}

function requireNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, '必须是有限数字');
  return value;
}

function requireInteger(value: unknown, path: string, min = 0): number {
  const n = requireNumber(value, path);
  if (!Number.isInteger(n) || n < min) fail(path, `必须是 >=${min} 的整数`);
  return n;
}

function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, '必须是布尔值');
  return value;
}

function requireEnum<T extends string>(value: unknown, path: string, allowed: Set<string>): T {
  if (typeof value !== 'string' || !allowed.has(value)) fail(path, `值非法（${String(value)}）`);
  return value as T;
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, '必须是数组');
  return value;
}

function validateAnchor(raw: unknown, path: string): Anchor {
  const rec = requireRecord(raw, path);
  const out: Anchor = {
    charStart: requireInteger(rec.charStart, `${path}.charStart`, 0),
    charEnd: requireInteger(rec.charEnd, `${path}.charEnd`, 0),
  };
  if (out.charEnd < out.charStart) fail(`${path}.charEnd`, '不能小于 charStart');
  if (rec.clauseNo !== undefined) out.clauseNo = requireString(rec.clauseNo, `${path}.clauseNo`, { allowEmpty: true });
  if (rec.paragraph !== undefined) out.paragraph = requireInteger(rec.paragraph, `${path}.paragraph`, 0);
  if (rec.page !== undefined) out.page = requireInteger(rec.page, `${path}.page`, 1);
  if (rec.verified !== undefined) out.verified = requireBoolean(rec.verified, `${path}.verified`);
  if (rec.confidence !== undefined) out.confidence = requireEnum<'exact' | 'fuzzy'>(rec.confidence, `${path}.confidence`, new Set(['exact', 'fuzzy']));
  if (rec.ambiguous !== undefined) out.ambiguous = requireBoolean(rec.ambiguous, `${path}.ambiguous`);
  return out;
}

function validateLegalBasisRef(raw: unknown, path: string): LegalBasisRef {
  const rec = requireRecord(raw, path);
  return {
    entryId: requireString(rec.entryId, `${path}.entryId`),
    checksum: requireString(rec.checksum, `${path}.checksum`),
    lawName: requireString(rec.lawName, `${path}.lawName`),
    articleNo: requireString(rec.articleNo, `${path}.articleNo`),
    version: requireString(rec.version, `${path}.version`),
    quote: requireString(rec.quote, `${path}.quote`),
  };
}

function validateEvidenceRef(raw: unknown, path: string): EvidenceRef {
  const rec = requireRecord(raw, path);
  const kind = requireString(rec.kind, `${path}.kind`);
  if (kind === 'contract') {
    return {
      kind: 'contract',
      quote: requireString(rec.quote, `${path}.quote`, { allowEmpty: true }),
      anchor: validateAnchor(rec.anchor, `${path}.anchor`),
    };
  }
  if (kind === 'rule') {
    const out: EvidenceRef = {
      kind: 'rule',
      ruleId: requireString(rec.ruleId, `${path}.ruleId`),
      title: requireString(rec.title, `${path}.title`, { allowEmpty: true }),
    };
    if (rec.checkPointId !== undefined) {
      (out as { checkPointId?: string }).checkPointId = requireString(rec.checkPointId, `${path}.checkPointId`);
    }
    return out;
  }
  if (kind === 'law') {
    return { kind: 'law', ref: validateLegalBasisRef(rec.ref, `${path}.ref`) };
  }
  if (kind === 'knowledge') {
    const out: EvidenceRef = {
      kind: 'knowledge',
      datasetId: requireString(rec.datasetId, `${path}.datasetId`),
      documentId: requireString(rec.documentId, `${path}.documentId`),
      documentName: requireString(rec.documentName, `${path}.documentName`, { allowEmpty: true }),
      quote: requireString(rec.quote, `${path}.quote`, { allowEmpty: true }),
    };
    if (rec.chunkId !== undefined) (out as { chunkId?: string }).chunkId = requireString(rec.chunkId, `${path}.chunkId`, { allowEmpty: true });
    if (rec.score !== undefined) (out as { score?: number }).score = requireNumber(rec.score, `${path}.score`);
    return out;
  }
  fail(`${path}.kind`, `未知证据类型（${kind}）`);
}

function validateReviewItem(raw: unknown, path: string): ReviewItem {
  const rec = requireRecord(raw, path);
  const evidenceRaw = requireArray(rec.evidence, `${path}.evidence`);
  if (evidenceRaw.length === 0) fail(`${path}.evidence`, '证据不得为空（拒绝丢失证据的结果）');
  const evidence = evidenceRaw.map((entry, index) => validateEvidenceRef(entry, `${path}.evidence[${index}]`));
  if (!evidence.some((entry) => entry.kind === 'contract')) {
    fail(`${path}.evidence`, '缺少合同原文证据（contract quote/anchor）');
  }
  const legalBasisStatus = requireEnum<'found' | 'not_found'>(rec.legalBasisStatus, `${path}.legalBasisStatus`, new Set(['found', 'not_found']));
  const legalBasisRefsRaw = requireArray(rec.legalBasisRefs, `${path}.legalBasisRefs`);
  const legalBasisRefs = legalBasisRefsRaw.map((ref, index) => validateLegalBasisRef(ref, `${path}.legalBasisRefs[${index}]`));
  if (legalBasisStatus === 'found' && legalBasisRefs.length === 0) {
    fail(`${path}.legalBasisRefs`, 'legalBasisStatus=found 时必须至少有一条绑定引用');
  }
  if (legalBasisStatus === 'not_found' && legalBasisRefs.length > 0) {
    fail(`${path}.legalBasisStatus`, 'legalBasisRefs 非空时 legalBasisStatus 必须为 found');
  }
  const fallbackRaw = requireArray(rec.fallbackTexts, `${path}.fallbackTexts`);
  const fallbackTexts = fallbackRaw.map((entry, index) => {
    const item = requireRecord(entry, `${path}.fallbackTexts[${index}]`);
    return {
      tier: requireEnum<FallbackTier>(item.tier, `${path}.fallbackTexts[${index}].tier`, FALLBACK_TIERS),
      text: requireString(item.text, `${path}.fallbackTexts[${index}].text`, { allowEmpty: true }),
    };
  });
  const escalationRaw = requireRecord(rec.escalation, `${path}.escalation`);
  const escalation: ReviewItem['escalation'] = {
    required: requireBoolean(escalationRaw.required, `${path}.escalation.required`),
  };
  if (escalationRaw.reason !== undefined) escalation.reason = requireString(escalationRaw.reason, `${path}.escalation.reason`, { allowEmpty: true });
  if (escalationRaw.targets !== undefined) {
    escalation.targets = requireArray(escalationRaw.targets, `${path}.escalation.targets`).map((target, index) => {
      const t = requireRecord(target, `${path}.escalation.targets[${index}]`);
      return {
        department: requireString(t.department, `${path}.escalation.targets[${index}].department`, { allowEmpty: true }),
        name: requireString(t.name, `${path}.escalation.targets[${index}].name`, { allowEmpty: true }),
      };
    });
  }
  const confidence = requireNumber(rec.confidence, `${path}.confidence`);
  if (confidence < 0 || confidence > 1) fail(`${path}.confidence`, '必须在 0..1 之间');
  const unlocated = rec.unlocated === undefined
    ? undefined
    : requireBoolean(rec.unlocated, `${path}.unlocated`);
  const quote = requireString(rec.quote, `${path}.quote`, { allowEmpty: unlocated === true });
  if (unlocated === true && quote.length > 0) {
    fail(`${path}.quote`, 'unlocated 项不得携带原文引用');
  }
  if (unlocated === true
    && evidence.some((entry) => entry.kind === 'contract' && entry.quote.length > 0)) {
    fail(`${path}.evidence`, 'unlocated 项的合同证据 quote 必须为空');
  }
  let details: Record<string, unknown> | undefined;
  if (rec.details !== undefined) {
    const rawDetails = requireRecord(rec.details, `${path}.details`);
    try {
      details = JSON.parse(JSON.stringify(rawDetails)) as Record<string, unknown>;
    } catch {
      fail(`${path}.details`, '必须是可 JSON 序列化对象');
    }
  }
  const out: ReviewItem = {
    reviewPointId: requireString(rec.reviewPointId, `${path}.reviewPointId`),
    category: requireEnum<ReviewCategory>(rec.category, `${path}.category`, CATEGORIES),
    severity: requireEnum<Severity>(rec.severity, `${path}.severity`, SEVERITIES),
    negotiationTier: requireEnum<NegotiationTier>(rec.negotiationTier, `${path}.negotiationTier`, TIERS),
    anchor: validateAnchor(rec.anchor, `${path}.anchor`),
    quote,
    ...(unlocated === true ? { unlocated: true } : {}),
    ...(details !== undefined ? { details } : {}),
    rationale: requireString(rec.rationale, `${path}.rationale`, { allowEmpty: true }),
    legalBasisStatus,
    legalBasisRefs,
    proposedText: requireString(rec.proposedText, `${path}.proposedText`, { allowEmpty: true }),
    fallbackTexts,
    confidence,
    needsConfirm: requireBoolean(rec.needsConfirm, `${path}.needsConfirm`),
    legalConfirmDefault: requireBoolean(rec.legalConfirmDefault, `${path}.legalConfirmDefault`),
    escalation,
    evidence,
    source: requireEnum<ReviewItem['source']>(rec.source, `${path}.source`, SOURCES),
  };
  if (unlocated === true && (out.needsConfirm !== true || out.escalation.required !== true)) {
    fail(`${path}.unlocated`, 'unlocated 项必须 needsConfirm=true 且 escalation.required=true');
  }
  if (rec.ruleId !== undefined) out.ruleId = requireString(rec.ruleId, `${path}.ruleId`);
  if (rec.checkPointId !== undefined) out.checkPointId = requireString(rec.checkPointId, `${path}.checkPointId`, { allowEmpty: true });
  return out;
}

function validateElements(raw: unknown, path: string): ContractElements {
  const rec = requireRecord(raw, path);
  const parties = requireArray(rec.parties, `${path}.parties`).map((item, index) => {
    const p = requireRecord(item, `${path}.parties[${index}]`);
    const out: ContractElements['parties'][number] = {
      roleLabel: requireString(p.roleLabel, `${path}.parties[${index}].roleLabel`, { allowEmpty: true }),
    };
    if (p.name !== undefined) out.name = requireString(p.name, `${path}.parties[${index}].name`, { allowEmpty: true });
    if (p.anchor !== undefined) out.anchor = validateAnchor(p.anchor, `${path}.parties[${index}].anchor`);
    return out;
  });
  const paymentNodes = requireArray(rec.paymentNodes, `${path}.paymentNodes`).map((item, index) => {
    const p = requireRecord(item, `${path}.paymentNodes[${index}]`);
    const out: ContractElements['paymentNodes'][number] = {
      index: requireInteger(p.index, `${path}.paymentNodes[${index}].index`, 0),
    };
    if (p.percent !== undefined) out.percent = requireNumber(p.percent, `${path}.paymentNodes[${index}].percent`);
    if (p.amount !== undefined) out.amount = requireNumber(p.amount, `${path}.paymentNodes[${index}].amount`);
    if (p.condition !== undefined) out.condition = requireString(p.condition, `${path}.paymentNodes[${index}].condition`, { allowEmpty: true });
    if (p.days !== undefined) out.days = requireNumber(p.days, `${path}.paymentNodes[${index}].days`);
    if (p.anchor !== undefined) out.anchor = validateAnchor(p.anchor, `${path}.paymentNodes[${index}].anchor`);
    return out;
  });
  const attachments = requireArray(rec.attachments, `${path}.attachments`).map((item, index) => {
    const a = requireRecord(item, `${path}.attachments[${index}]`);
    const out: ContractElements['attachments'][number] = {
      name: requireString(a.name, `${path}.attachments[${index}].name`, { allowEmpty: true }),
    };
    if (a.anchor !== undefined) out.anchor = validateAnchor(a.anchor, `${path}.attachments[${index}].anchor`);
    return out;
  });
  const elements: ContractElements = {
    ...(rec as unknown as ContractElements),
    parties,
    paymentNodes,
    attachments,
  };
  // 其余可选结构只做轻量校验（有值必须是对象/字符串），未知字段保留。
  for (const key of ['contractNo', 'signDate', 'effectiveDate']) {
    const value = rec[key];
    if (value !== undefined) requireString(value, `${path}.${key}`, { allowEmpty: true });
  }
  if (rec.amount !== undefined) {
    const a = requireRecord(rec.amount, `${path}.amount`);
    if (a.numeric !== undefined) requireNumber(a.numeric, `${path}.amount.numeric`);
    if (a.currency !== undefined) requireString(a.currency, `${path}.amount.currency`, { allowEmpty: true });
    if (a.upperCase !== undefined) requireString(a.upperCase, `${path}.amount.upperCase`, { allowEmpty: true });
    if (a.anchor !== undefined) validateAnchor(a.anchor, `${path}.amount.anchor`);
  }
  if (rec.jurisdiction !== undefined) {
    const j = requireRecord(rec.jurisdiction, `${path}.jurisdiction`);
    if (j.text !== undefined) requireString(j.text, `${path}.jurisdiction.text`, { allowEmpty: true });
    if (j.anchor !== undefined) validateAnchor(j.anchor, `${path}.jurisdiction.anchor`);
  }
  return elements;
}

function validateTemplateCheck(raw: unknown, path: string): TemplateCheckSummary {
  const rec = requireRecord(raw, path);
  const templateAccess = requireEnum<TemplateCheckSummary['templateAccess']>(rec.templateAccess, `${path}.templateAccess`, TEMPLATE_CHECK_ACCESSES);
  let template: TemplateCheckSummary['template'] = null;
  if (rec.template !== null && rec.template !== undefined) {
    const t = requireRecord(rec.template, `${path}.template`);
    const out: NonNullable<TemplateCheckSummary['template']> = {};
    if (t.templateId !== undefined) out.templateId = requireString(t.templateId, `${path}.template.templateId`, { allowEmpty: true });
    if (templateAccess === 'ok' || templateAccess === 'none') {
      if (t.documentName !== undefined) out.documentName = requireString(t.documentName, `${path}.template.documentName`, { allowEmpty: true });
      if (t.version !== undefined) out.version = requireString(t.version, `${path}.template.version`, { allowEmpty: true });
    } else if (t.documentName !== undefined || t.version !== undefined) {
      fail(`${path}.template`, '模板不可用（forbidden/missing）时不得包含名称/版本');
    }
    template = out;
  }
  const status = requireEnum<TemplateCheckSummary['status']>(rec.status, `${path}.status`, TEMPLATE_STATUSES);
  let reason: TemplateCheckSummary['reason'];
  if (rec.reason !== undefined) {
    reason = requireEnum<NonNullable<TemplateCheckSummary['reason']>>(rec.reason, `${path}.reason`, TEMPLATE_REASONS);
  } else if (status !== 'evaluated') {
    fail(`${path}.reason`, 'skipped/unavailable 必须提供 reason');
  }
  if (status === 'unavailable') {
    if (templateAccess !== 'forbidden' && templateAccess !== 'missing') {
      fail(`${path}.status`, 'unavailable 仅用于 forbidden/missing 模板');
    }
    if (reason !== 'template_forbidden' && reason !== 'template_missing') {
      fail(`${path}.reason`, 'unavailable 必须配 template_forbidden/template_missing');
    }
  }
  if ((templateAccess === 'forbidden' || templateAccess === 'missing') && status !== 'unavailable') {
    fail(`${path}.status`, 'forbidden/missing 模板必须为 unavailable');
  }
  if (status === 'evaluated' && (templateAccess !== 'ok' || reason !== undefined)) {
    fail(`${path}.status`, 'evaluated 仅用于 ok 模板且不得带 reason');
  }
  if (status === 'skipped' && (reason === 'template_forbidden' || reason === 'template_missing')) {
    fail(`${path}.reason`, 'skipped 不得使用模板不可用 reason');
  }
  const usesRaw = requireRecord(rec.usesCurrentTemplate, `${path}.usesCurrentTemplate`);
  const usesCurrentTemplate: TemplateCheckSummary['usesCurrentTemplate'] = {
    verdict: requireEnum(usesRaw.verdict, `${path}.usesCurrentTemplate.verdict`, new Set(['yes', 'no', 'unknown'])),
    threshold: requireNumber(usesRaw.threshold, `${path}.usesCurrentTemplate.threshold`),
  };
  if (usesRaw.reason !== undefined) {
    usesCurrentTemplate.reason = requireEnum(usesRaw.reason, `${path}.usesCurrentTemplate.reason`, new Set(['declared_match', 'declared_mismatch', 'coverage_low', 'no_declaration', 'n/a']));
  }
  if (usesRaw.coverage !== undefined) usesCurrentTemplate.coverage = requireNumber(usesRaw.coverage, `${path}.usesCurrentTemplate.coverage`);
  if (usesRaw.declaredName !== undefined) usesCurrentTemplate.declaredName = requireString(usesRaw.declaredName, `${path}.usesCurrentTemplate.declaredName`, { allowEmpty: true });
  if (usesRaw.declaredVersion !== undefined) usesCurrentTemplate.declaredVersion = requireString(usesRaw.declaredVersion, `${path}.usesCurrentTemplate.declaredVersion`, { allowEmpty: true });
  const lockedRaw = requireRecord(rec.locked, `${path}.locked`);
  const locked = {
    total: requireInteger(lockedRaw.total, `${path}.locked.total`, 0),
    passed: requireInteger(lockedRaw.passed, `${path}.locked.passed`, 0),
    changed: requireInteger(lockedRaw.changed, `${path}.locked.changed`, 0),
    missing: requireInteger(lockedRaw.missing, `${path}.locked.missing`, 0),
  };
  const fillRaw = requireRecord(rec.fillable, `${path}.fillable`);
  const fillable: TemplateCheckSummary['fillable'] = {
    total: requireInteger(fillRaw.total, `${path}.fillable.total`, 0),
    filled: requireInteger(fillRaw.filled, `${path}.fillable.filled`, 0),
    missing: requireInteger(fillRaw.missing, `${path}.fillable.missing`, 0),
  };
  if (fillRaw.optionalMissing !== undefined) fillable.optionalMissing = requireInteger(fillRaw.optionalMissing, `${path}.fillable.optionalMissing`, 0);
  if (fillRaw.unresolved !== undefined) fillable.unresolved = requireInteger(fillRaw.unresolved, `${path}.fillable.unresolved`, 0);
  return {
    template,
    templateAccess,
    comparisonEnabled: requireBoolean(rec.comparisonEnabled, `${path}.comparisonEnabled`),
    status,
    ...(reason ? { reason } : {}),
    lockedClauseCount: requireInteger(rec.lockedClauseCount, `${path}.lockedClauseCount`, 0),
    fillableFieldCount: requireInteger(rec.fillableFieldCount, `${path}.fillableFieldCount`, 0),
    usesCurrentTemplate,
    locked,
    fillable,
  };
}

function validateKnowledgeStatus(raw: unknown, path: string): KnowledgeStatus {
  const rec = requireRecord(raw, path);
  const datasets = requireArray(rec.datasets, `${path}.datasets`).map((item, index) => {
    const d = requireRecord(item, `${path}.datasets[${index}]`);
    return {
      id: requireString(d.id, `${path}.datasets[${index}].id`),
      name: requireString(d.name, `${path}.datasets[${index}].name`, { allowEmpty: true }),
      docCount: requireInteger(d.docCount, `${path}.datasets[${index}].docCount`, 0),
    };
  });
  const out: KnowledgeStatus = {
    configured: requireBoolean(rec.configured, `${path}.configured`),
    available: requireBoolean(rec.available, `${path}.available`),
    datasetIds: requireArray(rec.datasetIds, `${path}.datasetIds`).map((id, index) => requireString(id, `${path}.datasetIds[${index}]`)),
    datasets,
    missingDatasetCount: requireInteger(rec.missingDatasetCount, `${path}.missingDatasetCount`, 0),
    datasetIdsEmptySemantics: requireEnum<'none'>(rec.datasetIdsEmptySemantics, `${path}.datasetIdsEmptySemantics`, new Set(['none'])),
    topK: requireInteger(rec.topK, `${path}.topK`, 1),
    similarityThreshold: requireNumber(rec.similarityThreshold, `${path}.similarityThreshold`),
    retrievedChunks: requireInteger(rec.retrievedChunks, `${path}.retrievedChunks`, 0),
  };
  if (rec.degradedReason !== undefined) {
    out.degradedReason = requireEnum<NonNullable<KnowledgeStatus['degradedReason']>>(rec.degradedReason, `${path}.degradedReason`, KNOWLEDGE_DEGRADED);
  }
  return out;
}

function validateLawLibraryStatus(raw: unknown, path: string): LawLibraryStatus {
  const rec = requireRecord(raw, path);
  const out: LawLibraryStatus = {
    versionAligned: requireBoolean(rec.versionAligned, `${path}.versionAligned`),
    snapshotValid: requireBoolean(rec.snapshotValid, `${path}.snapshotValid`),
    configVersion: rec.configVersion === null ? null : requireString(rec.configVersion, `${path}.configVersion`),
    snapshotId: requireString(rec.snapshotId, `${path}.snapshotId`, { allowEmpty: true }),
    snapshotVersion: requireString(rec.snapshotVersion, `${path}.snapshotVersion`, { allowEmpty: true }),
    snapshotSource: requireEnum<LawLibraryStatus['snapshotSource']>(rec.snapshotSource, `${path}.snapshotSource`, LAW_SOURCES),
  };
  if (rec.configChecksum !== undefined) out.configChecksum = requireString(rec.configChecksum, `${path}.configChecksum`, { allowEmpty: true });
  if (rec.snapshotChecksum !== undefined) out.snapshotChecksum = requireString(rec.snapshotChecksum, `${path}.snapshotChecksum`, { allowEmpty: true });
  return out;
}

function validateDiagnostics(raw: unknown, path: string) {
  const rec = requireRecord(raw, path);
  const out = {
    droppedUnverified: requireInteger(rec.droppedUnverified, `${path}.droppedUnverified`, 0),
    fuzzyAnchored: requireInteger(rec.fuzzyAnchored, `${path}.fuzzyAnchored`, 0),
    gradeOverridden: requireInteger(rec.gradeOverridden, `${path}.gradeOverridden`, 0),
    failedGroups: requireInteger(rec.failedGroups, `${path}.failedGroups`, 0),
    droppedCitations: requireInteger(rec.droppedCitations, `${path}.droppedCitations`, 0),
    skippedRules: requireInteger(rec.skippedRules, `${path}.skippedRules`, 0),
    skippedCheckers: requireInteger(rec.skippedCheckers, `${path}.skippedCheckers`, 0),
    unknownSeedRuleIds: requireArray(rec.unknownSeedRuleIds, `${path}.unknownSeedRuleIds`).map((id, index) => requireString(id, `${path}.unknownSeedRuleIds[${index}]`)),
    templateChecksSkipped: requireBoolean(rec.templateChecksSkipped, `${path}.templateChecksSkipped`),
    unboundFillableUnresolved: requireInteger(rec.unboundFillableUnresolved, `${path}.unboundFillableUnresolved`, 0),
  } as ReviewResultPackage['diagnostics'];
  if (rec.templateCheckSkipReason !== undefined) {
    out.templateCheckSkipReason = requireString(rec.templateCheckSkipReason, `${path}.templateCheckSkipReason`, { allowEmpty: true });
  }
  return out;
}

function validateSummary(raw: unknown, path: string): ReviewResultPackage['summary'] {
  const rec = requireRecord(raw, path);
  const byCategoryRaw = requireRecord(rec.byCategory, `${path}.byCategory`);
  const byCategory: Record<string, number> = {};
  for (const [key, value] of Object.entries(byCategoryRaw)) {
    byCategory[key] = requireInteger(value, `${path}.byCategory.${key}`, 0);
  }
  return {
    total: requireInteger(rec.total, `${path}.total`, 0),
    mustFix: requireInteger(rec.mustFix, `${path}.mustFix`, 0),
    negotiate: requireInteger(rec.negotiate, `${path}.negotiate`, 0),
    lowConfirm: requireInteger(rec.lowConfirm, `${path}.lowConfirm`, 0),
    needsLegal: requireInteger(rec.needsLegal, `${path}.needsLegal`, 0),
    byCategory,
  };
}

function validateInput(raw: unknown, path: string): ReviewResultPackage['input'] {
  const rec = requireRecord(raw, path);
  const businessLines = requireArray(rec.businessLines, `${path}.businessLines`)
    .map((line, index) => requireEnum<BusinessLine>(line, `${path}.businessLines[${index}]`, BUSINESS_LINES));
  let template: ReviewResultPackage['input']['template'];
  if (rec.template !== null && rec.template !== undefined) {
    const t = requireRecord(rec.template, `${path}.template`);
    const access = requireEnum<'ok' | 'forbidden' | 'missing'>(t.templateAccess, `${path}.template.templateAccess`, TEMPLATE_ACCESSES);
    if (access === 'ok') {
      template = { templateAccess: 'ok' };
      if (t.templateId !== undefined) template.templateId = requireString(t.templateId, `${path}.template.templateId`, { allowEmpty: true });
      if (t.datasetId !== undefined) template.datasetId = requireString(t.datasetId, `${path}.template.datasetId`, { allowEmpty: true });
      if (t.documentId !== undefined) template.documentId = requireString(t.documentId, `${path}.template.documentId`, { allowEmpty: true });
      if (t.version !== undefined) template.version = requireString(t.version, `${path}.template.version`, { allowEmpty: true });
      if (t.documentName !== undefined) template.documentName = requireString(t.documentName, `${path}.template.documentName`, { allowEmpty: true });
    } else {
      template = { templateAccess: access };
      if (t.templateId !== undefined) template.templateId = requireString(t.templateId, `${path}.template.templateId`, { allowEmpty: true });
      for (const forbidden of ['version', 'documentName', 'datasetId', 'documentId']) {
        if (t[forbidden] !== undefined) fail(`${path}.template.${forbidden}`, '模板不可用时不得写入受限字段');
      }
    }
  }
  return {
    contractType: requireEnum<ContractType>(rec.contractType, `${path}.contractType`, CONTRACT_TYPES),
    contractTypeSource: requireEnum(rec.contractTypeSource, `${path}.contractTypeSource`, new Set(['detected', 'user', 'fallback'])),
    contractTypeConfidence: requireNumber(rec.contractTypeConfidence, `${path}.contractTypeConfidence`),
    myRole: requireEnum<OurRole>(rec.myRole, `${path}.myRole`, ROLES),
    ...(rec.myRoleLabel !== undefined ? { myRoleLabel: requireString(rec.myRoleLabel, `${path}.myRoleLabel`, { allowEmpty: true }) } : {}),
    businessLines,
    template: template ?? null,
    checklistLabel: requireString(rec.checklistLabel, `${path}.checklistLabel`),
  };
}

function validateDocument(raw: unknown, path: string): ReviewResultPackage['document'] {
  const rec = requireRecord(raw, path);
  const out: ReviewResultPackage['document'] = {
    fileName: requireString(rec.fileName, `${path}.fileName`, { allowEmpty: true }),
    kind: requireEnum(rec.kind, `${path}.kind`, new Set(['pdf', 'docx', 'txt'])),
    parserVersion: requireString(rec.parserVersion, `${path}.parserVersion`, { allowEmpty: true }),
  };
  if (rec.pageCount !== undefined) out.pageCount = requireInteger(rec.pageCount, `${path}.pageCount`, 0);
  if (rec.sha256 !== undefined) out.sha256 = requireString(rec.sha256, `${path}.sha256`, { allowEmpty: true });
  return out;
}

function validateV2(raw: Record<string, unknown>): ReviewPackageV2ParseResult {
  const warnings: string[] = [];
  if (raw.schemaVersion !== 2) fail('schemaVersion', '必须为 2');
  const reviewId = requireString(raw.reviewId, 'reviewId');
  const sessionId = requireString(raw.sessionId, 'sessionId');
  const seedVersion = requireString(raw.seedVersion, 'seedVersion');
  const configSource = requireEnum<'enterprise' | 'builtin'>(raw.configSource, 'configSource', new Set(['enterprise', 'builtin']));
  let configVersion: number | null;
  if (raw.configVersion === null) {
    configVersion = null;
  } else {
    configVersion = requireInteger(raw.configVersion, 'configVersion', 1);
  }
  if (configSource === 'builtin' && (configVersion !== null || configVersion === 0)) {
    fail('configVersion', 'builtin 时 configVersion 必须为 null');
  }
  if (configSource === 'enterprise' && configVersion === null) {
    fail('configVersion', 'enterprise 时 configVersion 必须 >=1');
  }
  const lawLibraryVersion = requireString(raw.lawLibraryVersion, 'lawLibraryVersion', { allowEmpty: true });
  const generatedAt = requireString(raw.generatedAt, 'generatedAt');
  const status = requireEnum<'completed' | 'partial' | 'failed'>(raw.status, 'status', new Set(['completed', 'partial', 'failed']));
  const input = validateInput(raw.input, 'input');
  const document = validateDocument(raw.document, 'document');
  const summary = validateSummary(raw.summary, 'summary');
  const elements = validateElements(raw.elements, 'elements');
  const templateCheck = validateTemplateCheck(raw.templateCheck, 'templateCheck');
  const items = requireArray(raw.items, 'items').map((item, index) => validateReviewItem(item, `items[${index}]`));
  const knowledgeStatus = validateKnowledgeStatus(raw.knowledgeStatus, 'knowledgeStatus');
  const lawLibraryStatus = validateLawLibraryStatus(raw.lawLibraryStatus, 'lawLibraryStatus');
  const diagnostics = validateDiagnostics(raw.diagnostics, 'diagnostics');
  const pkg: ReviewResultPackage = {
    ...(raw as unknown as ReviewResultPackage),
    schemaVersion: 2,
    reviewId,
    sessionId,
    seedVersion,
    configVersion,
    configSource,
    lawLibraryVersion,
    generatedAt,
    status,
    input,
    document,
    summary,
    elements,
    templateCheck,
    items,
    knowledgeStatus,
    lawLibraryStatus,
    diagnostics,
  };
  if (raw.configUpdatedAt !== undefined) pkg.configUpdatedAt = requireString(raw.configUpdatedAt, 'configUpdatedAt', { allowEmpty: true });
  if (raw.configPublishedAt !== undefined) pkg.configPublishedAt = requireString(raw.configPublishedAt, 'configPublishedAt', { allowEmpty: true });
  if (raw.configPublishedBy !== undefined) {
    const pb = requireRecord(raw.configPublishedBy, 'configPublishedBy');
    pkg.configPublishedBy = {
      id: requireString(pb.id, 'configPublishedBy.id', { allowEmpty: true }),
      displayName: requireString(pb.displayName, 'configPublishedBy.displayName', { allowEmpty: true }),
    };
  }
  const computedByCategory: Record<string, number> = {};
  for (const item of items) computedByCategory[item.category] = (computedByCategory[item.category] ?? 0) + 1;
  const computedSummary: ReviewResultPackage['summary'] = {
    total: items.length,
    mustFix: items.filter((item) => item.severity === 'high').length,
    negotiate: items.filter((item) => item.severity === 'medium').length,
    lowConfirm: items.filter((item) => item.severity === 'low').length,
    needsLegal: items.filter((item) => item.legalConfirmDefault).length,
    byCategory: computedByCategory,
  };
  if (JSON.stringify(computedSummary) !== JSON.stringify(summary)) {
    warnings.push('summary 计数与 items 不一致，已按 items 归一化');
    pkg.summary = computedSummary;
  }
  return { kind: 'v2', package: pkg, warnings };
}

function looksLegacy(raw: Record<string, unknown>): boolean {
  if (raw.schemaVersion === 2) return false;
  if (Array.isArray(raw.riskFindings) || Array.isArray(raw.comparisons)) return true;
  if (raw.schemaVersion === undefined || raw.schemaVersion === 1) {
    return Array.isArray(raw.findings) || raw.report !== undefined || raw.riskFindings !== undefined || raw.comparisons !== undefined;
  }
  return false;
}

/** 解析 review package：v2 严格校验；旧结果返回 legacy；非法 v2 返回 invalid。 */
export function parseReviewPackage(raw: unknown): ReviewPackageParseResult {
  if (!isRecord(raw)) {
    return { kind: 'invalid', error: '审查结果无法读取（格式无效）' };
  }
  if (raw.schemaVersion === 2) {
    try {
      return validateV2(raw);
    } catch (error) {
      const detail = error instanceof ValidationError ? error.message : '格式无效';
      return { kind: 'invalid', error: `审查结果无法读取（格式无效）：${detail}` };
    }
  }
  if (looksLegacy(raw)) {
    const findings = Array.isArray(raw.riskFindings)
      ? raw.riskFindings
      : Array.isArray(raw.comparisons)
        ? raw.comparisons
        : Array.isArray(raw.findings)
          ? raw.findings
          : [];
    const report = raw.report ?? (raw.title !== undefined || raw.sections !== undefined ? raw : null);
    return { kind: 'legacy', findings, report };
  }
  return { kind: 'invalid', error: '审查结果无法读取（不支持的版本）' };
}

export interface ReviewPackageValidation {
  valid: boolean;
  errors: string[];
}

/** 严格校验（不抛错）；返回校验错误列表。 */
export function validateReviewPackage(raw: unknown): ReviewPackageValidation {
  if (!isRecord(raw)) return { valid: false, errors: ['结果必须是对象'] };
  try {
    validateV2(raw);
    return { valid: true, errors: [] };
  } catch (error) {
    return { valid: false, errors: [error instanceof Error ? error.message : String(error)] };
  }
}

/** 归一化 v2：不合法直接抛错（写盘前调用）。 */
export function normalizeReviewPackage(raw: unknown): ReviewResultPackage {
  if (!isRecord(raw) || raw.schemaVersion !== 2) {
    throw new Error('审查结果不是 v2 格式');
  }
  return validateV2(raw).package;
}

export function isReviewPackageV2(raw: unknown): raw is ReviewResultPackage {
  return parseReviewPackage(raw).kind === 'v2';
}
