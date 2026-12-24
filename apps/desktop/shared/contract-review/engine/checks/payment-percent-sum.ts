import type { CheckerContext, CheckerOutcome } from '../types.js';
import { anchorForRange, lineRangeAt } from '../extract-elements.js';
import { passOutcome, unknownOutcome } from './helpers.js';

export function checkPaymentPercentSum(ctx: CheckerContext): CheckerOutcome {
  const expected = typeof ctx.checkPoint.checker?.params.expected_percent === 'number'
    ? ctx.checkPoint.checker.params.expected_percent
    : 100;
  const tolerance = typeof ctx.checkPoint.checker?.params.tolerance === 'number'
    ? ctx.checkPoint.checker.params.tolerance
    : 0.01;
  const nodes = ctx.elements.paymentNodes.filter((node) => typeof node.percent === 'number');
  if (nodes.length === 0) {
    return unknownOutcome(ctx, { expected, tolerance, nodes: 0, reason: 'no_payment_nodes' });
  }
  const percents = nodes.map((node) => node.percent!);
  const sum = percents.reduce((acc, value) => acc + value, 0);
  const roundedSum = Math.round(sum * 10000) / 10000;
  const mismatch = Math.abs(roundedSum - expected) > tolerance;

  // 节点金额合计 vs 合同金额
  const amounts: number[] = [];
  for (const node of ctx.elements.paymentNodes) {
    if (typeof node.amount === 'number') amounts.push(node.amount);
  }
  const amountSum = amounts.reduce((acc, value) => acc + value, 0);
  const totalAmount = ctx.elements.amount?.numeric;
  const amountMismatch = totalAmount !== undefined
    && amounts.length === ctx.elements.paymentNodes.length
    && amounts.length > 0
    && Math.abs(amountSum - totalAmount) > tolerance;

  if (!mismatch && !amountMismatch) {
    return passOutcome(ctx, {
      expected,
      tolerance,
      sum: roundedSum,
      percents,
      ...(amounts.length > 0 ? { amountSum, totalAmount } : {}),
    });
  }

  const firstNode = nodes[0]!;
  const anchorStart = firstNode.anchor?.charStart ?? 0;
  const line = lineRangeAt(ctx.structure.text, anchorStart);
  const anchor = anchorForRange(ctx.structure, ctx.clauses, line.start, line.end);
  const quote = ctx.structure.text.slice(anchor.charStart, anchor.charEnd);
  const details: Record<string, unknown> = {
    expected,
    tolerance,
    sum: roundedSum,
    percents,
    ...(amountMismatch ? { amountSum, totalAmount } : {}),
  };
  const parts: string[] = [];
  if (mismatch) {
    parts.push(`付款节点比例合计 ${roundedSum}%，与约定 ${expected}% 不一致（节点：${percents.map((p) => `${p}%`).join('+')}）`);
  }
  if (amountMismatch) {
    parts.push(`付款节点金额合计 ${amountSum} 与合同金额 ${totalAmount} 不一致`);
  }
  const rationale = parts.join('；');
  return {
    status: 'fail',
    quote,
    anchor,
    details,
    findings: [{ quote, anchor, rationale, details }],
  };
}
