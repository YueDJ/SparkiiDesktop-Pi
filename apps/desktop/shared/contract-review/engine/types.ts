/**
 * 确定性引擎输入/输出类型（spec §4.3.2）。
 */
import type {
  Anchor,
  ContractElements,
  ContractType,
  NegotiationTier,
  ReviewItem,
  Severity,
  OurRole,
  BusinessLine,
} from '../domain.js';
import type { DocumentStructure } from '../../../../../packages/connectors/src/document/types.js';

export interface EngineClause {
  id: string;
  clauseNo?: string;
  heading?: string;
  charStart: number;
  charEnd: number;
  text: string;
}

export interface EngineCheck {
  ruleId: string;
  checkPointId: string;
  status: 'pass' | 'fail' | 'unknown';
  severity: Severity;
  negotiationTier: NegotiationTier;
  quote: string;
  anchor: Anchor;
  details: Record<string, unknown>;
}

export interface EngineSnapshot {
  engineVersion: string;
  clauses: EngineClause[];
  elements: ContractElements;
  checks: EngineCheck[];
  findings: ReviewItem[];
  stats: {
    clauseCount: number;
    failCount: number;
    unknownCount: number;
    elementFieldCount: number;
  };
}

export interface EngineInput {
  contractType: ContractType;
  myRole: OurRole;
  businessLines?: BusinessLine[];
  /** 可选：也可以把模板放在 input 里（与 args.template 等价） */
  template?: import('../domain.js').TemplateModel | null;
}

export interface EngineCompany {
  legalName?: string;
  aliases?: string[];
}

export interface CheckerFinding {
  quote: string;
  anchor: Anchor;
  rationale: string;
  details: Record<string, unknown>;
  /** 可选：模板 checker 等需要为同 checkpoint 多 finding 生成唯一 reviewPointId 前缀 */
  reviewPointIdSuffix?: string;
}

export interface CheckerOutcome {
  status: 'pass' | 'fail' | 'unknown';
  quote: string;
  anchor: Anchor;
  details: Record<string, unknown>;
  findings: CheckerFinding[];
}

export interface CheckerContext {
  structure: DocumentStructure;
  clauses: EngineClause[];
  elements: ContractElements;
  rule: import('../rules/schema.js').EffectiveRule;
  checkPoint: import('../rules/schema.js').RuleCheckPoint;
  input: EngineInput;
  company?: EngineCompany | null;
}

export type CheckerFn = (ctx: CheckerContext) => CheckerOutcome;
