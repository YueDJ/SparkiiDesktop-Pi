/**
 * 合同审核 P0 平台配置消费接口（W0 接口冻结草案）。
 *
 * 来源：spec §3.1/§3.2/§4.1/§4.11，契约终版（SparkiiRAG `e7829b79`）§2/§4/§5/§8。
 * - 本文件只放类型/常量；内部字段统一 camelCase，wire snake_case 只允许出现在 adapter。
 * - `ContractConfigViewState`（真实跨 IPC 载荷）绝不包含 etag 原始值、票、规则全文、
 *   clauses 原文、调试字段；完整配置/etag 仅在 Main 内的 `InternalContractConfigState`。
 * - `configSummary.template` 仅 ok 才可携带 version/documentName；forbidden/missing
 *   只保留 templateId/templateAccess/lockedCount/fillableCount。
 */
import type {
  BusinessLine,
  ContractType,
  NegotiationTier,
  OurRole,
  ReviewCategory,
  Severity,
  TemplateAccess,
  TemplateModel,
} from './domain.js';

export type ConfigSource = 'enterprise' | 'builtin' | 'cache';
export type ConfigPhase =
  | 'idle'
  | 'syncing'
  | 'ready'
  | 'stale'
  | 'unconfigured'
  | 'platform-unsupported'
  | 'auth-required'
  | 'access-disabled';

export type ConfigLastErrorKind =
  | 'server'
  | 'network'
  | 'auth'
  | 'forbidden'
  | 'invalid'
  | 'regression'
  | 'bootstrap-partial'
  | 'platform-unsupported';

export type NegotiationScale = 'lenient' | 'balanced' | 'strict';

export interface NormalizedCompany {
  legalName: string;
  aliases: string[];
  unifiedSocialCreditCode: string;
  registeredAddress: string;
  legalRepresentative: string;
  contactName: string;
  contactTitle: string;
  contactEmail: string;
}

export interface NormalizedRole {
  defaultOurRole: OurRole;
  negotiationScale: NegotiationScale;
  escalationTargets: Array<{ department: string; name: string }>;
}

export interface NormalizedReviewRule {
  id: string;
  category: ReviewCategory;
  title: string;
  severity: Severity;
  enabled: boolean;
  checkpoints: string[];
  /** 固定三档槽位表（与 revisions.a/b/c 一一对应） */
  tiers: ['must_hold', 'priority', 'concede'];
  defaultTier: NegotiationTier;
  revisions: { a: string; b: string; c: string };
  basis: string;
}

export interface NormalizedKnowledge {
  datasetIds: string[];
  datasets: Array<{ id: string; name: string; docCount: number }>;
  missingDatasetCount: number;
  /** 内部哨兵：dataset_ids=[] 一律=不绑定任何库，绝不退化为全部可读库 */
  datasetIdsEmptySemantics: 'none';
  topK: number;
  similarityThreshold: number;
}

export interface LawLibraryPointer {
  id: string;
  version: string;
  updatedAt: string;
  /** 64 位小写 sha256 hex（无前缀）；只作不透明校验值，不自行重算/改写契约公式 */
  checksum: string;
  entryCount: number;
}

export type NormalizedConfigDiagnosticCode =
  | 'unknown_business_line'
  | 'unknown_role'
  | 'unknown_rule_category'
  | 'unknown_rule_severity'
  | 'unknown_rule_tier'
  | 'invalid_rule'
  | 'invalid_company'
  | 'template_invalid'
  | 'template_clauses_invalid'
  | 'law_library_id_mismatch'
  | 'missing_field'
  | 'unknown_field_ignored';

export interface NormalizedConfigDiagnostic {
  code: NormalizedConfigDiagnosticCode;
  path: string;
  ruleId?: string;
  detail?: string;
}

/**
 * 内部归一化企业配置（仅 Main 持有完整值；renderer 只能拿脱敏 configSummary）。
 * 数组顺序保持 wire/文件输入顺序（templates[].clauses/locked_clauses/fillable_fields 不重排）。
 */
export interface NormalizedContractConfig {
  configVersion: number;
  updatedAt: string;
  publishedAt: string;
  publishedBy: { id: string; displayName: string };
  company: NormalizedCompany;
  role: NormalizedRole;
  businessLines: BusinessLine[];
  /** P0 0..1 项；数组顺序保持输入顺序 */
  templates: TemplateModel[];
  /** 完整清单，全量替换语义（不是增量；无 enabled_rule_ids） */
  reviewRules: NormalizedReviewRule[];
  /** 缺省 "企业审查清单" */
  checklistName: string;
  knowledge: NormalizedKnowledge;
  lawLibrary: LawLibraryPointer;
  warnings: string[];
  templateForbiddenCount: number;
  /** adapter 容错诊断（未知枚举跳过/未知规则 id 等；不跨 IPC 给 renderer 原文） */
  diagnostics: NormalizedConfigDiagnostic[];
}

export interface ConfigCacheFile {
  cacheVersion: 3;
  /** scheme+host[:port] */
  platformOrigin: string;
  userKey: string;
  /** 不透明字符串（不解析版本/不拼接；可能含 ACL 指纹） */
  etag: string;
  /** >= 1（仅用于展示 pin/版本比较，非 ETag 解析） */
  configVersion: number;
  updatedAt: string;
  fetchedAt: string;
  lastCheckedAt: string;
  config: NormalizedContractConfig;
}

export interface ConfigSummaryTemplate {
  templateId?: string;
  templateAccess: TemplateAccess;
  /** 仅 ok 可带（forbidden/missing 不得出现） */
  version?: string;
  /** 仅 ok 可带（forbidden/missing 不得出现） */
  documentName?: string;
  /** 来自 locked_clause_count（缺省 0）或 ok 数组数量 */
  lockedCount: number;
  /** 来自 fillable_field_count（缺省 0）或 ok 数组数量 */
  fillableCount: number;
  /**
   * W6 集成 additive（仅 ok 且 wire 为合法 boolean 时出现）：
   * comparison_enabled=false → 模板检查未启用（不得显示通过）；缺省/非法不出现（不得 coercion 为 false）。
   * forbidden/missing 保持受限 6 字段脱敏形状，不带本字段。
   */
  comparisonEnabled?: boolean;
}

/** R2：renderer 所需的脱敏配置摘要；绝不包含 etag/票/规则全文/clauses 原文/调试字段。 */
export interface ConfigSummary {
  source: 'enterprise' | 'builtin';
  configVersion: number | null;
  /** "企业清单 v3"/"企业审查清单" 或 "通用内置清单" */
  checklistLabel: string;
  company: { legalName?: string; aliases?: string[] };
  role: { defaultOurRole: OurRole; negotiationScale?: NegotiationScale };
  businessLines: BusinessLine[];
  template: ConfigSummaryTemplate | null;
}

export interface ConfigViewKnowledge {
  datasetIds: string[];
  datasets: Array<{ id: string; name: string; docCount: number }>;
  missingDatasetCount: number;
  datasetIdsEmptySemantics: 'none';
  topK: number;
  similarityThreshold: number;
}

export interface ConfigViewLawLibrary {
  configuredId: string | null;
  configuredVersion: string | null;
  configuredChecksum: string | null;
  snapshotId: string | null;
  snapshotVersion: string | null;
  snapshotChecksum: string | null;
  snapshotSource: 'platform' | 'cache' | 'bundled' | 'none';
  versionAligned: boolean;
  snapshotValid: boolean;
}

/** renderer 视图状态（IPC 载荷；无 etag 原始值/票/规则全文/clauses 原文）。 */
export interface ContractConfigViewState {
  phase: ConfigPhase;
  source: ConfigSource;
  /** 仅哈希标识，不含邮箱/票 */
  userKey: string;
  active?: {
    configVersion: number;
    updatedAt?: string;
    publishedAt?: string;
    publishedBy?: { id: string; displayName: string };
    fetchedAt: string;
    stale: boolean;
    etagMatched: boolean;
  };
  newVersion?: {
    configVersion: number;
    updatedAt?: string;
    discoveredFrom: 'bootstrap' | 'config';
  };
  lastError?: {
    kind: ConfigLastErrorKind;
    message: string;
    retryable: boolean;
    at: string;
    requestId?: string;
  };
  knowledge: ConfigViewKnowledge;
  lawLibrary: ConfigViewLawLibrary;
  configSummary: ConfigSummary;
  lastCheckedAt?: string;
}

export interface InternalActiveConfig extends NonNullable<ContractConfigViewState['active']> {
  /** 不透明 ETag 原始值，仅 Main 内部保存，永不跨 IPC */
  etag: string;
  /** 完整归一化配置（含 review_rules 全文与模板 clauses），永不跨 IPC */
  config: NormalizedContractConfig;
}

/** Main 内部状态（test/IPC 断言不得序列化出 etag/完整配置）。 */
export interface InternalContractConfigState extends Omit<ContractConfigViewState, 'active'> {
  active?: InternalActiveConfig;
}

export interface PinnedLawLibraryRef {
  id: string;
  version: string;
  checksum: string;
}

/**
 * 每个审核的配置快照（`users/<userKey>/reviews/<reviewId>/config-snapshot.json`）。
 * 不含 changelog（客户端响应本身不含）；etag 仅内部，不跨 IPC/不进结果包。
 */
export interface PinnedConfigSnapshot {
  schemaVersion: 1;
  reviewId: string;
  userKey: string;
  source: 'enterprise' | 'builtin';
  /** 企业配置版本 >=1；builtin 为 null */
  configVersion: number | null;
  etag?: string;
  updatedAt?: string;
  publishedAt?: string;
  publishedBy?: { id: string; displayName: string };
  /**
   * enterprise 为当前 pin 的企业配置；builtin 为 canonical 内置配置
   * （company 空、默认 role、businessLines=[]、templates=[]、reviewRules=[]，
   * 不伪造企业字段；实际内置规则由 seedVersion 解析）。
   */
  config: NormalizedContractConfig;
  /** N9：桌面 seed 版本（builtin/企业均记录） */
  seedVersion: string;
  lawLibrary: PinnedLawLibraryRef;
  lawSnapshotSource: 'platform' | 'cache' | 'bundled' | 'none';
  knowledge: NormalizedKnowledge;
}

export type BootstrapAppConfigStatus =
  | { status: 'published'; configVersion: number; updatedAt: string }
  | { status: 'none' };

/** platform-session 暴露给 config-service 的 bootstrap 合同审核切片。 */
export interface BootstrapContractSlice {
  /** 读取成功才为 true；缺失/false 不等于未配置的充分证据 */
  featureEnabled: boolean;
  /** undefined = 键不出现（读取失败/旧平台）；null = 解析异常（保守按失败处理） */
  appConfig?: BootstrapAppConfigStatus | null;
  /** bootstrap tenant.partial；键缺失且 partial=true 必须按同步异常处理 */
  partial: boolean;
  roles: string[];
}

export interface ContractConfigRefreshRequest {
  forceAcl?: boolean;
}

export type ContractConfigRefreshReason = 'login' | 'open' | 'start-review' | 'manual' | 'update';

export interface ContractPreflightDraftInput {
  contractType?: ContractType;
  myRole?: OurRole;
  businessLines?: BusinessLine[];
  templateId?: string;
}

export interface ContractPreflightRequest {
  sessionId: string;
  documentPath: string;
  draftInput?: ContractPreflightDraftInput;
  /** 用户选择来源（chooser/drop），仅用于诊断日志字段。 */
  source?: 'chooser' | 'drop';
}

export interface ContractPreflightChecklistPreview {
  checklistLabel: string;
  effectiveRuleIds: string[];
  enabledCount: number;
  byCategory: Partial<Record<ReviewCategory, number>>;
}

/** R3 preflight 返回（不返回规则全文/clauses 原文）。 */
export interface ContractPreflightResult {
  contractType: ContractType;
  /** spec §4.1.3 preflight 固定 detected|fallback；用户调整后的 source='user' 记录在 ReviewResultPackage.input（开始审核后） */
  contractTypeSource: 'detected' | 'fallback';
  contractTypeConfidence: number;
  myRole: OurRole;
  myRoleLabel: string;
  checklistPreview?: ContractPreflightChecklistPreview;
}

export interface ContractStartReviewInput {
  contractType?: ContractType;
  myRole?: OurRole;
  businessLines?: BusinessLine[];
  templateId?: string;
}

export interface ContractStartReviewRequest {
  sessionId: string;
  documentPath: string;
  input: ContractStartReviewInput;
  /** 仅 resume 分支使用；resume 时不 forceAcl/不重 pin/不新建 reviewId */
  reviewId?: string;
  resume?: boolean;
}

export type ContractExportKind = 'opinion' | 'revised' | 'clean';

export interface ContractExportRequest {
  sessionId: string;
  reviewId: string;
  kind: ContractExportKind;
  fileName: string;
}

export interface ContractExportResult {
  ok: boolean;
  kind?: ContractExportKind;
  fileName?: string;
  targetPath?: string;
  /** W5 最小 additive：未能自动应用的已采纳建议等导出警告（面板常驻提示）。 */
  warnings?: string[];
  error?: { code: string; message: string; retryable?: boolean };
}

/** W0 冻结的 IPC 通道名（无 sparkii:contractResume；resume 走 contractStartReview({resume:true})）。 */
export const CONTRACT_IPC_CHANNELS = {
  configState: 'sparkii:contractConfigState',
  configRefresh: 'sparkii:contractConfigRefresh',
  configUpdateNow: 'sparkii:contractConfigUpdateNow',
  configEvent: 'sparkii:event:contract-config',
  openPlatformSettings: 'sparkii:openPlatformContractSettings',
  preflight: 'sparkii:contractPreflight',
  startReview: 'sparkii:contractStartReview',
  cancelReview: 'sparkii:contractCancelReview',
  getReview: 'sparkii:contractGetReview',
  listReviews: 'sparkii:contractListReviews',
  saveDecision: 'sparkii:contractSaveDecision',
  export: 'sparkii:contractExport',
} as const;

export type ContractIpcChannel = (typeof CONTRACT_IPC_CHANNELS)[keyof typeof CONTRACT_IPC_CHANNELS];
