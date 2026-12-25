/**
 * 合同审核 P0 内部领域模型（W0 接口冻结草案）。
 *
 * 纪律（B17）：
 * - 这里是 SparkiiDesktop 的内部领域枚举/类型，不是平台契约 wire 字面量；
 *   wire→内部映射只允许发生在 `shared/contract-review/config/platform-adapter.ts`（W1）。
 * - 内部枚举值当前与契约 v1 同名只为可读；契约改名/增删枚举时只改 adapter 映射表。
 * - UI 中文标签统一由本文件的 labels 常量/纯函数提供。
 * - 本文件只放类型、常量与纯函数 labels，不放业务逻辑、不依赖 Node/Electron。
 */

/** 风险级别：high 必改 / medium 建议争取 / low 需确认（不等于需法务）。 */
export type Severity = 'high' | 'medium' | 'low';

/** 谈判档位：与 severity 独立；legal_confirm 是需法务确认。 */
export type NegotiationTier = 'must_hold' | 'priority' | 'concede' | 'legal_confirm';

/** 规则三档改法槽位：must_hold↔a / priority↔b / concede↔c。 */
export type RevisionSlot = 'a' | 'b' | 'c';

/** fallbackTexts 可用的三档槽位（不含 legal_confirm）。 */
export type FallbackTier = 'must_hold' | 'priority' | 'concede';

export type OurRole = 'party_a' | 'party_b';

export type ReviewCategory =
  | 'general'
  | 'parties'
  | 'scope'
  | 'payment'
  | 'delivery'
  | 'change'
  | 'ip_confidentiality'
  | 'breach'
  | 'dispute'
  | 'attachments'
  | 'negotiation'
  | 'bim_special'
  | 'software_special'
  | 'procurement_special';

/** B12 合同类型闭集（确定性识别/用户调整/回退 other）。 */
export type ContractType =
  | 'bim'
  | 'software'
  | 'procurement'
  | 'subcontract'
  | 'nda'
  | 'service'
  | 'sales'
  | 'lease'
  | 'other';

export type BusinessLine = 'bim' | 'software' | 'procurement' | 'subcontract' | 'other';

export const SEVERITY_LABELS: Record<Severity, string> = {
  high: '必改',
  medium: '建议争取',
  low: '需确认',
};

export const NEGOTIATION_TIER_LABELS: Record<NegotiationTier, string> = {
  must_hold: '必须坚持',
  priority: '重点争取',
  concede: '可让步',
  legal_confirm: '需法务确认',
};

export const OUR_ROLE_LABELS: Record<OurRole, string> = {
  party_a: '甲方',
  party_b: '乙方',
};

export const REVIEW_CATEGORY_LABELS: Record<ReviewCategory, string> = {
  general: '一、总原则',
  parties: '二、主体与基础信息',
  scope: '三、合同范围与交付内容',
  payment: '四、金额、税费与付款',
  delivery: '五、交付、验收与工期',
  change: '六、变更与签证',
  ip_confidentiality: '七、知识产权与保密',
  breach: '八、违约、赔偿与解除',
  dispute: '九、争议解决与通知',
  attachments: '十、附件与签署',
  negotiation: '十一、谈判尺度',
  bim_special: 'BIM 专项',
  software_special: '软件专项',
  procurement_special: '采购专项',
};

export const CONTRACT_TYPE_LABELS: Record<ContractType, string> = {
  bim: 'BIM 合同',
  software: '软件合同',
  procurement: '采购合同',
  subcontract: '分包合同',
  nda: '保密协议',
  service: '服务合同',
  sales: '买卖合同',
  lease: '租赁合同',
  other: '其他/通用',
};

export const BUSINESS_LINE_LABELS: Record<BusinessLine, string> = {
  bim: 'BIM',
  software: '软件',
  procurement: '采购',
  subcontract: '分包',
  other: '其他',
};

export function severityLabel(value: Severity): string {
  return SEVERITY_LABELS[value];
}

export function negotiationTierLabel(value: NegotiationTier): string {
  return NEGOTIATION_TIER_LABELS[value];
}

export function ourRoleLabel(value: OurRole): string {
  return OUR_ROLE_LABELS[value];
}

export function reviewCategoryLabel(value: ReviewCategory): string {
  return REVIEW_CATEGORY_LABELS[value];
}

export function contractTypeLabel(value: ContractType): string {
  return CONTRACT_TYPE_LABELS[value];
}

export function businessLineLabel(value: BusinessLine): string {
  return BUSINESS_LINE_LABELS[value];
}

export interface Anchor {
  /** 例如 "第7条" / "7.2" */
  clauseNo?: string;
  /** 0-based 段落序 */
  paragraph?: number;
  /** 1-based 页号（PDF/OCR） */
  page?: number;
  /** UTF-16 code unit offset，相对 canonical DocumentStructure.text */
  charStart: number;
  charEnd: number;
  /** 是否通过原文回查 */
  verified?: boolean;
  confidence?: 'exact' | 'fuzzy';
  /** 多处匹配/降级待确认 */
  ambiguous?: boolean;
}

export interface LegalBasisRef {
  /** 法规快照命中条目的 entry_id（必须来自本次命中集合） */
  entryId: string;
  /** 条目 checksum（与平台/本地快照一致，校验绑定） */
  checksum: string;
  /** 规范法名（来自快照 entry） */
  lawName: string;
  /** 规范化条号（来自快照 entry） */
  articleNo: string;
  /** 法规库 version（YYYY.MM，来自实际引用快照） */
  version: string;
  /** 条文原文片段（必须是 entry.text 的连续子串） */
  quote: string;
}

export type EvidenceRef =
  | { kind: 'contract'; quote: string; anchor: Anchor }
  | { kind: 'rule'; ruleId: string; checkPointId?: string; title: string }
  | { kind: 'law'; ref: LegalBasisRef }
  | {
      kind: 'knowledge';
      datasetId: string;
      documentId: string;
      documentName: string;
      chunkId?: string;
      quote: string;
      score?: number;
    };

export interface ReviewItem {
  /** 稳定 id，例如 `rule:payment-amount-case#cp1`；确定性优先 */
  reviewPointId: string;
  ruleId?: string;
  /** 稳定 checkpoint id（seed 文本指纹匹配）或 cp<index> */
  checkPointId?: string;
  category: ReviewCategory;
  /** 由生效规则锁定；LLM 不得改级 */
  severity: Severity;
  /** 来自生效规则 default_tier（与 severity 独立） */
  negotiationTier: NegotiationTier;
  anchor: Anchor;
  /** 必须可回查原文（缺失类条款用最近段落，见 spec 4.3）；未定位项为空字符串并由 unlocated=true 标识 */
  quote: string;
  /** 原文未定位（缺失条款类 finding 无真实签署区/正文上下文）：不参与原文替换，UI/审核结果需明确提示 */
  unlocated?: boolean;
  /** 可选附加诊断（如 anchorStatus: 'located' | 'unlocated'），保留供审计/UI 使用 */
  details?: Record<string, unknown>;
  rationale: string;
  legalBasisStatus: 'found' | 'not_found';
  /** 仅绑定本地检索命中的法规快照条目；空时 UI 精确显示「未在法规库找到对应依据」 */
  legalBasisRefs: LegalBasisRef[];
  /** 建议改法（最小改动，替换 quote 区间）；权威来源=规则 revisions 建议槽 */
  proposedText: string;
  /** 除建议槽外的合法档位文本（按 must_hold→priority→concede 顺序、按文本去重） */
  fallbackTexts: Array<{ tier: FallbackTier; text: string }>;
  confidence: number;
  /** 需人工确认：severity==='low' || anchor 降级（模糊/多匹配/未验证）；不等于需法务 */
  needsConfirm: boolean;
  /** default_tier==='legal_confirm'（需法务确认的生成时默认值；用户复核结果见 ReviewDecision.needsLegal） */
  legalConfirmDefault: boolean;
  escalation: {
    required: boolean;
    reason?: string;
    targets?: Array<{ department: string; name: string }>;
  };
  /** 解析层不得丢弃；含合同/规则/法条/知识 */
  evidence: EvidenceRef[];
  source: 'deterministic' | 'llm' | 'deterministic+llm';
}

export interface ContractElements {
  parties: Array<{ roleLabel: string; name?: string; anchor?: Anchor }>;
  contractNo?: string;
  signDate?: string;
  effectiveDate?: string;
  amount?: { numeric?: number; currency?: string; upperCase?: string; anchor?: Anchor };
  taxRate?: { value?: string; anchor?: Anchor };
  paymentNodes: Array<{
    index: number;
    percent?: number;
    amount?: number;
    condition?: string;
    days?: number;
    anchor?: Anchor;
  }>;
  delivery?: { period?: string; anchor?: Anchor };
  acceptance?: { period?: string; standard?: string; anchor?: Anchor };
  breach?: { rate?: string; cap?: string; anchor?: Anchor };
  jurisdiction?: { text?: string; anchor?: Anchor };
  ip?: { ownership?: string; anchor?: Anchor };
  confidentiality?: { term?: string; anchor?: Anchor };
  attachments: Array<{ name: string; anchor?: Anchor }>;
  signature?: { anchor?: Anchor };
}

export type TemplateAccess = 'ok' | 'forbidden' | 'missing';
export type TemplateCheckAccess = TemplateAccess | 'none';

export interface TemplateClause {
  clauseNo: number;
  text: string;
  locked: boolean;
  fillable: boolean;
  fillableFields: string[];
}

export interface LockedClause {
  clauseNo: number;
  title?: string;
  excerpt?: string;
}

export interface FillableField {
  key: string;
  label: string;
  clauseNo: number;
  group?: string;
  required?: boolean;
}

/**
 * 模板模型（来自 config-snapshot `templates[0]`，不联网/不调文档接口）。
 * 受限态（forbidden/missing）必须清空 documentName/clauses/lockedClauses/fillableFields；
 * version 仅内部按需保留，不得进入 configSummary/UI/结果包/导出。
 */
export interface TemplateModel {
  templateId?: string;
  documentName?: string;
  version?: string;
  /**
   * ok 时必须有合法 boolean；wire 缺失/非法一律为 null（adapter 归 template_invalid），
   * 严禁 coercion 为 false；仅 === false 才判定 comparison_disabled。
   */
  comparisonEnabled: boolean | null;
  templateAccess: TemplateAccess;
  lockedClauseCount: number;
  fillableFieldCount: number;
  clauses: TemplateClause[];
  lockedClauses: LockedClause[];
  fillableFields: FillableField[];
  /**
   * adapter 内部结构非法标记（B4）：wire 的 locked_clauses/fillable_fields 缺失或非数组、
   * clause 缺 required 布尔/数组等。不得进 configSummary/UI/结果包/导出；
   * validateTemplateClausesStructure 必须因此判 clauses_invalid（绝不静默 evaluated/报通过）。
   */
  structureInvalid?: boolean;
}

export interface TemplateCheckSummary {
  /** forbidden/missing 只可含 templateId；name/version 不得写入结果包/展示 */
  template: { templateId?: string; documentName?: string; version?: string } | null;
  /** none = templates[0] 不存在 */
  templateAccess: TemplateCheckAccess;
  /** 三态均下发；ok 缺/非法由 adapter 归 template_invalid，不 coercion 为 false */
  comparisonEnabled: boolean;
  /** unavailable 仅 forbidden/missing；skipped 无模板/未启用/规则/异常响应未绑定 */
  status: 'evaluated' | 'skipped' | 'unavailable';
  reason?:
    | 'no_template'
    | 'comparison_disabled'
    | 'template_forbidden'
    | 'template_missing'
    | 'rule_missing'
    | 'template_invalid'
    | 'clauses_invalid';
  /** forbidden/missing 来自 locked_clause_count（缺省 0）；ok 为锁定条款数 */
  lockedClauseCount: number;
  /** forbidden/missing 来自 fillable_field_count（缺省 0）；ok 为可填字段数 */
  fillableFieldCount: number;
  usesCurrentTemplate: {
    verdict: 'yes' | 'no' | 'unknown';
    reason?: 'declared_match' | 'declared_mismatch' | 'coverage_low' | 'no_declaration' | 'n/a';
    coverage?: number;
    threshold: number;
    declaredName?: string;
    declaredVersion?: string;
  };
  locked: { total: number; passed: number; changed: number; missing: number };
  fillable: {
    total: number;
    filled: number;
    missing: number;
    optionalMissing?: number;
    unresolved?: number;
  };
}

export interface KnowledgeStatus {
  configured: boolean;
  available: boolean;
  datasetIds: string[];
  datasets: Array<{ id: string; name: string; docCount: number }>;
  missingDatasetCount: number;
  datasetIdsEmptySemantics: 'none';
  topK: number;
  similarityThreshold: number;
  retrievedChunks: number;
  degradedReason?:
    | 'not_configured'
    | 'no_binding'
    | 'no_accessible_dataset'
    | 'offline'
    | 'auth_required'
    | 'retrieval_failed';
}

export interface LawLibraryStatus {
  versionAligned: boolean;
  snapshotValid: boolean;
  configVersion: string | null;
  configChecksum?: string;
  snapshotId: string;
  snapshotVersion: string;
  snapshotChecksum?: string;
  snapshotSource: 'platform' | 'cache' | 'bundled' | 'none';
}

export interface DiagnosticsSummary {
  droppedUnverified: number;
  fuzzyAnchored: number;
  gradeOverridden: number;
  failedGroups: number;
  droppedCitations: number;
  skippedRules: number;
  skippedCheckers: number;
  unknownSeedRuleIds: string[];
  templateChecksSkipped: boolean;
  templateCheckSkipReason?: string;
  unboundFillableUnresolved: number;
}

export interface ReviewResultPackage {
  schemaVersion: 2;
  reviewId: string;
  sessionId: string;
  /** N9：builtin/企业均记录桌面 seed 版本，重跑可追溯 */
  seedVersion: string;
  /** 企业配置版本（>=1）；builtin 回退为 null（不得写 0 或伪造版本） */
  configVersion: number | null;
  configSource: 'enterprise' | 'builtin';
  configUpdatedAt?: string;
  configPublishedAt?: string;
  configPublishedBy?: { id: string; displayName: string };
  lawLibraryVersion: string;
  generatedAt: string;
  status: 'completed' | 'partial' | 'failed';
  input: {
    contractType: ContractType;
    contractTypeSource: 'detected' | 'user' | 'fallback';
    contractTypeConfidence: number;
    myRole: OurRole;
    myRoleLabel?: string;
    businessLines: BusinessLine[];
    /**
     * forbidden/missing 时只允许 templateId/templateAccess（不得带 version/documentName/
     * datasetId/documentId 等受限字段，见 B6=A）。
     */
    template?: {
      templateId?: string;
      datasetId?: string;
      documentId?: string;
      version?: string;
      documentName?: string;
      templateAccess: TemplateAccess;
    } | null;
    checklistLabel: string;
  };
  document: {
    fileName: string;
    kind: 'pdf' | 'docx' | 'txt';
    pageCount?: number;
    sha256?: string;
    parserVersion: string;
  };
  summary: {
    total: number;
    /** severity high */
    mustFix: number;
    /** severity medium */
    negotiate: number;
    /** severity low（需人工确认，不等于需法务） */
    lowConfirm: number;
    /** legalConfirmDefault 数量（需法务确认默认计数；UI 复核后按 decisions 重算） */
    needsLegal: number;
    byCategory: Record<string, number>;
  };
  elements: ContractElements;
  templateCheck: TemplateCheckSummary;
  items: ReviewItem[];
  knowledgeStatus: KnowledgeStatus;
  lawLibraryStatus: LawLibraryStatus;
  diagnostics: DiagnosticsSummary;
}

/** 用户复核决策（B9：needsLegal 默认=legalConfirmDefault，用户可手动标记/撤销）。 */
export interface ReviewDecision {
  reviewPointId: string;
  status: 'pending' | 'accepted' | 'ignored';
  chosenTier: NegotiationTier;
  finalText: string;
  edited: boolean;
  needsLegal: boolean;
  note?: string;
  updatedAt: string;
}

export interface ReviewDecisionsFile {
  schemaVersion: 1;
  reviewId: string;
  decisions: Record<string, ReviewDecision>;
  updatedAt: string;
  /** 规范化 JSON 的 sha256，用于导出快照一致性 */
  digest: string;
}

export type ContractProgressPhase =
  | 'prepare'
  | 'parse'
  | 'deterministic'
  | 'retrieve'
  | 'review'
  | 'verify'
  | 'finalize';

export interface ContractProgress {
  reviewId: string;
  sessionId: string;
  runId: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
  phase: ContractProgressPhase;
  stages: Array<{
    id: 'parse' | 'checklist' | 'verify' | 'suggest';
    label: string;
    state: 'pending' | 'active' | 'done' | 'failed';
  }>;
  groups: Array<{
    id: string;
    title: string;
    state: 'pending' | 'running' | 'done' | 'failed';
    attempts: number;
    error?: string;
  }>;
  startedAt: string;
  updatedAt: string;
  error?: { code: string; message: string };
}
