/**
 * R3 审核前 preflight 纯函数（供 W4 IPC handler 调用）：
 * - 确定性识别 contractType/source/confidence（B12）；
 * - myRole 用 company.legalName 全文位置识别（aliases 仅黑名单），未命中回退配置默认；
 * - businessLines 默认来自配置/草稿输入；按生效规则输出 checklistPreview（不返回规则全文/clauses 原文）；
 * - 附带模板脱敏摘要（受限态不含 name/version）。
 */
import type { DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';
import {
  ourRoleLabel,
  type BusinessLine,
  type ContractType,
  type OurRole,
  type ReviewCategory,
  type TemplateModel,
} from '../domain.js';
import type {
  ConfigSummaryTemplate,
  ContractPreflightDraftInput,
  ContractPreflightResult,
  NormalizedReviewRule,
} from '../types-config.js';
import { loadSeed } from '../seed/load.js';
import type { EffectiveRuleSet, SeedRuleSet } from '../rules/schema.js';
import { normalizeBusinessLines } from '../rules/categories.js';
import { resolveEffectiveRules } from '../rules/resolve.js';
import { splitClauses } from '../engine/clause-split.js';
import { detectContractType } from '../engine/contract-type.js';
import { detectMyRoleFromElements } from '../engine/extract-elements.js';
import { summarizeTemplate } from '../template/model.js';

export interface PreflightCompany {
  legalName?: string;
  aliases?: string[];
}

export interface PreflightRole {
  defaultOurRole?: OurRole;
}

export interface PreflightConfig {
  source?: 'enterprise' | 'builtin';
  reviewRules?: NormalizedReviewRule[];
  businessLines?: BusinessLine[];
  checklistName?: string;
  checklistLabel?: string;
  templates?: TemplateModel[];
  template?: TemplateModel | null;
  /** 兼容直接传 configSummary 的公司/角色/模板摘要（W4 handler 便捷路径） */
  company?: PreflightCompany | null;
  role?: PreflightRole | null;
  templateSummary?: ConfigSummaryTemplate | null;
}

export interface PreflightArgs {
  structure: DocumentStructure;
  fileName?: string;
  company?: PreflightCompany | null;
  role?: PreflightRole | null;
  config?: PreflightConfig | null;
  draftInput?: ContractPreflightDraftInput;
  seed?: SeedRuleSet;
  /** 可选：Main 已有完整生效规则时直接用于预览（避免重复解析）。 */
  effectiveRules?: EffectiveRuleSet;
}

/**
 * W0 ContractPreflightResult 的附加可选字段（不改冻结 types-config：
 * 报告为 W3 additive 输出，W4/W6 可按需消费）。
 */
export interface ContractPreflightOutput extends ContractPreflightResult {
  businessLines: BusinessLine[];
  templateSummary: ConfigSummaryTemplate | null;
}

function isSummaryTemplate(value: unknown): value is ConfigSummaryTemplate {
  return Boolean(value && typeof value === 'object'
    && 'lockedCount' in value
    && 'fillableCount' in value
    && !('clauses' in value));
}

export function runPreflight(args: PreflightArgs): ContractPreflightOutput {
  const { structure } = args;
  const clauses = splitClauses(structure);
  const draft = args.draftInput;
  const company = args.company ?? args.config?.company ?? null;
  const role = args.role ?? args.config?.role ?? null;
  const detection = detectContractType({
    structure,
    fileName: args.fileName,
  });
  const contractType: ContractType = draft?.contractType ?? detection.contractType;
  const contractTypeSource: 'detected' | 'fallback' = draft?.contractType
    ? 'detected'
    : detection.source;
  const contractTypeConfidence = draft?.contractType
    ? (detection.contractType === draft.contractType ? detection.confidence : 1)
    : detection.confidence;

  const detectedRole = detectMyRoleFromElements(structure, company, clauses);
  const myRole: OurRole = draft?.myRole
    ?? detectedRole
    ?? role?.defaultOurRole
    ?? 'party_b';
  const myRoleLabel = ourRoleLabel(myRole);

  const businessLines = normalizeBusinessLines(
    draft?.businessLines !== undefined
      ? draft.businessLines
      : args.config?.businessLines,
  );

  const seed = args.seed ?? loadSeed();
  let effective: EffectiveRuleSet;
  if (args.effectiveRules) {
    effective = args.effectiveRules;
  } else {
    const enterprise = args.config?.reviewRules
      ? {
          reviewRules: args.config.reviewRules,
          businessLines,
          checklistName: args.config.checklistName,
        }
      : null;
    effective = resolveEffectiveRules(seed, enterprise, {
      contractType,
      myRole,
      businessLines,
    });
  }

  const byCategory: Partial<Record<ReviewCategory, number>> = {};
  for (const rule of effective.rules) {
    byCategory[rule.category] = (byCategory[rule.category] ?? 0) + 1;
  }
  const checklistLabel = args.config?.checklistLabel
    ?? args.config?.checklistName
    ?? (args.config?.source === 'builtin'
      ? '通用内置清单'
      : args.config?.reviewRules
        ? '企业审查清单'
        : '通用内置清单');
  const checklistPreview = {
    checklistLabel,
    effectiveRuleIds: effective.rules.map((rule) => rule.id),
    enabledCount: effective.rules.filter((rule) => rule.enabled).length,
    byCategory,
  };

  const rawTemplate = args.config?.template ?? args.config?.templates?.[0] ?? null;
  let templateSummary: ConfigSummaryTemplate | null;
  if (args.config?.templateSummary !== undefined) {
    templateSummary = args.config.templateSummary;
  } else if (rawTemplate && isSummaryTemplate(rawTemplate)) {
    templateSummary = rawTemplate;
  } else {
    templateSummary = summarizeTemplate(rawTemplate as TemplateModel | null);
  }

  return {
    contractType,
    contractTypeSource,
    contractTypeConfidence,
    myRole,
    myRoleLabel,
    checklistPreview,
    businessLines,
    templateSummary,
  };
}
