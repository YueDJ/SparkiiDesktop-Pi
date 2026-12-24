import type { CheckerContext, CheckerOutcome } from '../types.js';
import { extractElements, findAmountCasePairs, parseChineseAmount } from '../extract-elements.js';
import { passOutcome, unknownOutcome } from './helpers.js';

export function checkAmountCaseMismatch(ctx: CheckerContext): CheckerOutcome {
  const pairs = findAmountCasePairs(ctx.structure, ctx.clauses);
  const elements = ctx.elements ?? extractElements(ctx.structure, ctx.company, ctx.clauses);
  const mismatches: Array<{
    quote: string;
    anchor: typeof pairs[number]['anchor'];
    upperCase: string;
    upperNumeric: number | null;
    arabic: number;
    delta: number;
  }> = [];

  for (const pair of pairs) {
    const upperNumeric = pair.upperNumeric ?? parseChineseAmount(pair.upperCase);
    if (upperNumeric === null) continue;
    if (Math.abs(upperNumeric - pair.arabic) > 0.005) {
      mismatches.push({
        quote: pair.quote,
        anchor: pair.anchor,
        upperCase: pair.upperCase,
        upperNumeric,
        arabic: pair.arabic,
        delta: upperNumeric - pair.arabic,
      });
    }
  }

  // 若全文没有成对「大写（¥阿拉伯）」但 elements 同时抽到两者，也校对一次。
  if (pairs.length === 0 && elements.amount?.upperCase && elements.amount.numeric !== undefined) {
    const upperNumeric = parseChineseAmount(elements.amount.upperCase);
    if (upperNumeric !== null && Math.abs(upperNumeric - elements.amount.numeric) > 0.005) {
      mismatches.push({
        quote: ctx.structure.text.slice(elements.amount.anchor?.charStart ?? 0, elements.amount.anchor?.charEnd ?? 0),
        anchor: elements.amount.anchor ?? { charStart: 0, charEnd: 0, verified: true, confidence: 'exact' },
        upperCase: elements.amount.upperCase,
        upperNumeric,
        arabic: elements.amount.numeric,
        delta: upperNumeric - elements.amount.numeric,
      });
    }
  }

  if (mismatches.length === 0) {
    if (pairs.length === 0 && !elements.amount) {
      return unknownOutcome(ctx, { pairs: 0, reason: 'no_amount_found' });
    }
    return passOutcome(ctx, { pairs: pairs.length, mismatches: 0 });
  }

  const findings = mismatches.map((mismatch) => ({
    quote: mismatch.quote,
    anchor: mismatch.anchor,
    rationale: `金额大写与阿拉伯数字不一致：${mismatch.upperCase}（${mismatch.upperNumeric}）≠ ¥${mismatch.arabic}，差额 ${mismatch.delta}。`,
    details: {
      upperCase: mismatch.upperCase,
      upperNumeric: mismatch.upperNumeric,
      arabic: mismatch.arabic,
      delta: mismatch.delta,
    },
  }));
  const first = findings[0]!;
  return {
    status: 'fail',
    quote: first.quote,
    anchor: first.anchor,
    details: { mismatches: mismatches.length, first: first.details },
    findings,
  };
}
