import type { CheckerContext, CheckerOutcome } from '../types.js';
import { extractDateFacts, type DateFacts } from '../extract-elements.js';
import { passOutcome, unknownOutcome } from './helpers.js';

type DateField = keyof Omit<DateFacts, 'anchors'>;

const DATE_KEY_MAP: Record<string, DateField> = {
  sign_date: 'signDate',
  effective_date: 'effectiveDate',
  start_date: 'startDate',
  delivery_date: 'deliveryDate',
  acceptance_date: 'acceptanceDate',
  warranty_end: 'warrantyEnd',
};

export function checkDateOrder(ctx: CheckerContext): CheckerOutcome {
  const params = ctx.checkPoint.checker?.params ?? {};
  const rawPairs = Array.isArray(params.pairs)
    ? params.pairs
    : [
        ['sign_date', 'effective_date'],
        ['effective_date', 'start_date'],
        ['delivery_date', 'acceptance_date'],
        ['acceptance_date', 'warranty_end'],
      ];
  const facts = extractDateFacts(ctx.structure, ctx.clauses);
  const findings: CheckerOutcome['findings'] = [];
  const evaluatedPairs: Array<Record<string, unknown>> = [];

  for (const rawPair of rawPairs) {
    if (!Array.isArray(rawPair) || rawPair.length < 2) continue;
    const firstKey = String(rawPair[0]);
    const secondKey = String(rawPair[1]);
    const firstField = DATE_KEY_MAP[firstKey];
    const secondField = DATE_KEY_MAP[secondKey];
    if (!firstField || !secondField) continue;
    const firstDate = facts[firstField];
    const secondDate = facts[secondField];
    if (!firstDate || !secondDate) {
      evaluatedPairs.push({ pair: [firstKey, secondKey], skipped: true });
      continue;
    }
    evaluatedPairs.push({ pair: [firstKey, secondKey], firstDate, secondDate, ok: firstDate <= secondDate });
    if (firstDate > secondDate) {
      const info = facts.anchors[secondField] ?? facts.anchors[firstField];
      if (!info) continue;
      const anchor = {
        charStart: info.start,
        charEnd: info.end,
        verified: true,
        confidence: 'exact' as const,
        ...(ctx.clauses.find((c) => info.start >= c.charStart && info.start < c.charEnd)?.clauseNo
          ? { clauseNo: ctx.clauses.find((c) => info.start >= c.charStart && info.start < c.charEnd)!.clauseNo }
          : {}),
      };
      const quote = info.quote;
      const rationale = `日期先后矛盾：${firstKey}（${firstDate}）晚于 ${secondKey}（${secondDate}）。`;
      findings.push({
        quote,
        anchor,
        rationale,
        details: { pair: [firstKey, secondKey], firstDate, secondDate, firstField, secondField },
      });
    }
  }

  if (findings.length === 0) {
    const anyDate = Object.keys(facts.anchors).length > 0;
    if (!anyDate) return unknownOutcome(ctx, { pairs: evaluatedPairs, reason: 'no_dates_found' });
    return passOutcome(ctx, { pairs: evaluatedPairs, violations: 0 });
  }
  const first = findings[0]!;
  return {
    status: 'fail',
    quote: first.quote,
    anchor: first.anchor,
    details: { violations: findings.length, pair: first.details.pair },
    findings,
  };
}
