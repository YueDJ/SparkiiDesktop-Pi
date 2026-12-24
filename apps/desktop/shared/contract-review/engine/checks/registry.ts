/**
 * 确定性 checker 注册表（按 seed `_desktop.checkpoints[].checker.key` 调用）。
 * 模板三个 checker 由 `runTemplateCheck` 统一编排（需要汇总 locked/fillable/usesCurrentTemplate），
 * 此处登记键以便完整性检查；引擎主循环跳过 template.*，不在逐 checkpoint 循环重复执行。
 */
import type { CheckerFn } from '../types.js';
import { checkAmountCaseMismatch } from './amount-case-mismatch.js';
import { checkPaymentPercentSum } from './payment-percent-sum.js';
import { checkDateOrder } from './date-order.js';
import { checkPartyConsistency } from './party-consistency.js';
import { checkWordingProhibited } from './wording-prohibited.js';
import { checkRateThreshold } from './rate-threshold.js';
import { checkClausePresence } from './clause-presence.js';
import { TEMPLATE_CHECKER_KEYS, templateCheckerNotStandalone } from '../../template/check.js';

const BASE_CHECKERS: Record<string, CheckerFn> = {
  'amount.case-mismatch': checkAmountCaseMismatch,
  'payment.percent-sum': checkPaymentPercentSum,
  'date.order': checkDateOrder,
  'party.consistency': checkPartyConsistency,
  'wording.prohibited': checkWordingProhibited,
  'rate.threshold': checkRateThreshold,
  'clause.presence': checkClausePresence,
};

export const TEMPLATE_CHECKER_KEY_SET = new Set<string>(TEMPLATE_CHECKER_KEYS);

export const CHECKER_REGISTRY: Record<string, CheckerFn> = {
  ...BASE_CHECKERS,
  ...Object.fromEntries(
    TEMPLATE_CHECKER_KEYS.map((key) => [
      key,
      (() => templateCheckerNotStandalone(key)) as CheckerFn,
    ]),
  ),
};

export function getChecker(key: string): CheckerFn | undefined {
  return CHECKER_REGISTRY[key];
}

export function isTemplateCheckerKey(key: string): boolean {
  return TEMPLATE_CHECKER_KEY_SET.has(key);
}

export function listCheckerKeys(): string[] {
  return Object.keys(CHECKER_REGISTRY).sort();
}
