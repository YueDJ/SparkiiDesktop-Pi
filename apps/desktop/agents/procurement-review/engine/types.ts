export type Dim = 'qty' | 'price' | 'time' | 'compliance' | 'completeness';
export type Level = 'high' | 'mid';
export type SourceKind = 'pull' | 'upload';
export type PolicyKb = 'default' | null;

export interface Cite {
  label: string;
  refs: Array<{ kind: string; id?: string; text?: string }>;
}

export interface PlanLine {
  id: string;
  code: string | null;
  name: string;
  qty: number | null;
  unit: string | null;
  unitPrice: number | null;
  requestDate?: string;
  applicant?: string;
}

export interface JoinedLine extends PlanLine {
  stockQty: number | null;
  usageQty: number | null;
  medianPrice: number | null;
  dealCount: number;
  transitQty: number | null;
  transitRef: string | null;
  qtyOpen: boolean;
  priceOpen: boolean;
  timeOpen: boolean;
}

export interface FactTables {
  stock: Array<{ code: string; qty: number; asOf: string; source: SourceKind }>;
  usage: Array<{ code: string; qty: number; days: number; source: SourceKind }>;
  deals: Array<{ code: string; unitPrice: number; at: string; qty?: number; vendor?: string; source: SourceKind }>;
  transit: Array<{ code: string; qty: number; ref: string; at?: string; source: SourceKind }>;
}

export interface Rules {
  qty: { coverMonthsHigh: number; stockDaysMin: number; coverMonthsLow: number };
  price: { highPct: number; midPct: number; minSamples: number; staleMonths: number };
  time: { defaultWindowDays: number };
  stockStaleDays: number;
}

export interface RuleHit {
  id: string;
  rowId: string;
  dim: Dim;
  level: Level;
  ruleId: string;
  metrics: Record<string, number | string | null>;
  cite: Cite;
}

export interface Conflict {
  code: string;
  field: 'stock' | 'usage' | 'deal' | 'transit' | 'planQty' | 'planPrice';
  pull: number | string;
  upload: number | string;
}

export type DimensionStatus =
  | 'evaluated'
  | 'not_submitted'
  | 'no_records_in_window'
  | 'submitted_no_records';

export interface DimensionEvaluation {
  status: DimensionStatus;
  submitted: boolean;
  /** 已提交该维度的明细行数。 */
  rows: number;
  /** 落在所选窗口内的明细行数（量维度无时间窗口，等同 rows）。 */
  inWindow: number;
}

export interface PackRanges {
  usageDays: 30 | 90 | 180;
  priceMonths: 6 | 12 | 24;
  transitDays: 15 | 30 | 60;
}

export interface EvaluationSnapshot {
  lines: JoinedLine[];
  hits: RuleHit[];
  closed: { qty: boolean; price: boolean; time: boolean; compliance: boolean };
  conflicts: Conflict[];
  /**
   * 区分「未提交对照表」与「已提交但所选窗口内无记录」；
   * 旧会话的 evaluation 快照可能没有该字段，界面按 closed 回退到旧文案。
   */
  dimensions?: { qty: DimensionEvaluation; price: DimensionEvaluation; time: DimensionEvaluation };
  windows?: PackRanges;
  banner?: string;
}

export interface PackInput {
  plan: PlanLine[];
  facts: FactTables;
  rules: Rules;
  policyKb: PolicyKb;
  ranges: PackRanges;
  asOf: string;
}
