/**
 * 确定性引擎入口（纯函数，无 Node/Electron/模型依赖）：
 * evaluateContract({ structure, effectiveRules, input, company, template? }) → EngineSnapshot
 *
 * - 条款切分 → 要素抽取 → checker 驱动检查 → 确定性 ReviewItem；
 * - 无 checker 的检查点不报错（交 LLM）；template.* 由 runTemplateCheck 统一编排；
 * - 同一输入重复运行结果逐字一致（无时间/随机/网络）。
 */
import type { DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';
import type { TemplateCheckSummary, TemplateModel } from '../domain.js';
import type { EffectiveRule, EffectiveRuleSet } from '../rules/schema.js';
import { splitClauses } from './clause-split.js';
import { extractElements } from './extract-elements.js';
import type {
  CheckerContext,
  EngineCheck,
  EngineClause,
  EngineCompany,
  EngineInput,
  EngineSnapshot,
} from './types.js';
import { buildDeterministicReviewItem } from './review-item.js';
import { getChecker, isTemplateCheckerKey } from './checks/registry.js';
import { runTemplateCheck, type TemplateCheckDiagnostics } from '../template/check.js';

export const ENGINE_VERSION = 'contract-engine-v1';

export interface EvaluateContractArgs {
  structure: DocumentStructure;
  effectiveRules: EffectiveRuleSet | EffectiveRule[];
  input: EngineInput;
  company?: EngineCompany | null;
  /** 配置快照模板：传入（含 null）时同阶段执行模板检查并附加 templateCheck。 */
  template?: TemplateModel | null;
}

export interface ContractEvaluation extends EngineSnapshot {
  templateCheck?: TemplateCheckSummary;
  templateDiagnostics?: TemplateCheckDiagnostics;
}

function rulesFromArgs(effectiveRules: EffectiveRuleSet | EffectiveRule[]): EffectiveRule[] {
  const list = Array.isArray(effectiveRules) ? effectiveRules : effectiveRules.rules;
  return list.filter((rule) => rule.enabled);
}

function countElementFields(elements: EngineSnapshot['elements']): number {
  let count = 0;
  for (const value of Object.values(elements)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (value.length > 0) count++;
      continue;
    }
    if (typeof value === 'object') {
      if (Object.values(value as Record<string, unknown>).some((entry) => entry !== undefined)) count++;
      continue;
    }
    count++;
  }
  return count;
}

export function evaluateContract(args: EvaluateContractArgs): ContractEvaluation {
  const { structure, input, company } = args;
  const clauses: EngineClause[] = splitClauses(structure);
  const elements = extractElements(structure, company, clauses);
  const rules = rulesFromArgs(args.effectiveRules);
  const checks: EngineCheck[] = [];
  const findings: EngineSnapshot['findings'] = [];

  for (const rule of rules) {
    for (const checkPoint of rule.checkPoints) {
      if (!checkPoint.checker) continue; // 无 checker → 交 LLM，不报错
      const key = checkPoint.checker.key;
      if (isTemplateCheckerKey(key)) continue; // 模板检查统一由 runTemplateCheck 编排
      const checker = getChecker(key);
      if (!checker) continue; // 未知 checker 键不崩（交 LLM/后续扩展）
      const ctx: CheckerContext = {
        structure,
        clauses,
        elements,
        rule,
        checkPoint,
        input,
        company,
      };
      let outcome;
      try {
        outcome = checker(ctx);
      } catch (error) {
        checks.push({
          ruleId: rule.id,
          checkPointId: checkPoint.id,
          status: 'unknown',
          severity: rule.severity,
          negotiationTier: rule.defaultTier,
          quote: '',
          anchor: { charStart: 0, charEnd: 0, verified: false, confidence: 'fuzzy' },
          details: { error: error instanceof Error ? error.message : String(error) },
        });
        continue;
      }
      checks.push({
        ruleId: rule.id,
        checkPointId: checkPoint.id,
        status: outcome.status,
        severity: rule.severity,
        negotiationTier: rule.defaultTier,
        quote: outcome.quote,
        anchor: outcome.anchor,
        details: outcome.details,
      });
      if (outcome.status !== 'fail') continue;
      const rawFindings = outcome.findings.length > 0
        ? outcome.findings
        : [{
            quote: outcome.quote,
            anchor: outcome.anchor,
            rationale: `${rule.title}（${checkPoint.text}）`,
            details: outcome.details,
          }];
      rawFindings.forEach((finding, index) => {
        findings.push(buildDeterministicReviewItem({
          rule,
          checkPointId: checkPoint.id,
          quote: finding.quote,
          anchor: finding.anchor,
          rationale: finding.rationale,
          details: finding.details,
          ...(index === 0 ? {} : { reviewPointIdSuffix: String(index + 1) }),
        }));
      });
    }
  }

  const result: ContractEvaluation = {
    engineVersion: ENGINE_VERSION,
    clauses,
    elements,
    checks,
    findings,
    stats: {
      clauseCount: clauses.length,
      failCount: checks.filter((check) => check.status === 'fail').length,
      unknownCount: checks.filter((check) => check.status === 'unknown').length,
      elementFieldCount: countElementFields(elements),
    },
  };

  const templateProvided = args.template !== undefined || input.template !== undefined;
  const templateValue = args.template !== undefined ? args.template : input.template;
  if (templateProvided) {
    const templateOutcome = runTemplateCheck({
      structure,
      template: templateValue,
      effectiveRules: args.effectiveRules,
      clauses,
    });
    result.checks.push(...templateOutcome.checks);
    result.findings.push(...templateOutcome.findings);
    result.stats.failCount = result.checks.filter((check) => check.status === 'fail').length;
    result.stats.unknownCount = result.checks.filter((check) => check.status === 'unknown').length;
    result.templateCheck = templateOutcome.summary;
    result.templateDiagnostics = templateOutcome.diagnostics;
  }

  return result;
}
