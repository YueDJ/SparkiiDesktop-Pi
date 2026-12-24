/**
 * contractPreflight handler 的纯逻辑包装：用 W2 DocumentStructure + W3 runPreflight +
 * W1 脱敏 configSummary（公司/角色/业务线/模板摘要）+ Main 内部 reviewRules（仅用于清单预览，
 * 不返回规则全文/clauses 原文/etag/票）。
 */
import type { DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';
import type { BusinessLine } from '../../../shared/contract-review/domain.js';
import type {
  ConfigSummary,
  ConfigSummaryTemplate,
  ContractPreflightDraftInput,
  ContractPreflightResult,
  NormalizedReviewRule,
} from '../../../shared/contract-review/types-config.js';
import { runPreflight } from '../../../shared/contract-review/preflight/run.js';

export interface RunContractPreflightArgs {
  structure: DocumentStructure;
  fileName?: string;
  configSummary: ConfigSummary;
  /** 仅 Main 内部：企业 reviewRules；builtin 时为空 */
  reviewRules?: NormalizedReviewRule[];
  draftInput?: ContractPreflightDraftInput;
}

export interface ContractPreflightHandlerResult extends ContractPreflightResult {
  businessLines: BusinessLine[];
  templateSummary: ConfigSummaryTemplate | null;
}

export function runContractPreflight(args: RunContractPreflightArgs): ContractPreflightHandlerResult {
  const summary = args.configSummary;
  const enterprise = summary.source === 'enterprise';
  const result = runPreflight({
    structure: args.structure,
    ...(args.fileName ? { fileName: args.fileName } : {}),
    // 我方身份/公司/默认角色只取脱敏 configSummary（aliases 仅黑名单，不作我方识别）。
    company: enterprise ? summary.company : null,
    role: { defaultOurRole: summary.role.defaultOurRole },
    config: {
      source: enterprise ? 'enterprise' : 'builtin',
      ...(enterprise && args.reviewRules ? { reviewRules: args.reviewRules } : {}),
      businessLines: [...summary.businessLines],
      checklistLabel: enterprise ? summary.checklistLabel : '通用内置清单',
      templateSummary: summary.template,
    },
    ...(args.draftInput ? { draftInput: args.draftInput } : {}),
  });
  // 只返回脱敏结果（runPreflight 本身不返回规则全文/clauses 原文；这里再次白名单化）。
  return {
    contractType: result.contractType,
    contractTypeSource: result.contractTypeSource,
    contractTypeConfidence: result.contractTypeConfidence,
    myRole: result.myRole,
    myRoleLabel: result.myRoleLabel,
    ...(result.checklistPreview ? { checklistPreview: result.checklistPreview } : {}),
    businessLines: result.businessLines,
    templateSummary: result.templateSummary,
  };
}
