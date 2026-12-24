import type { CheckerContext, CheckerOutcome } from '../types.js';
import { anchorForRange, lineRangeAt } from '../extract-elements.js';
import { passOutcome } from './helpers.js';

export function checkWordingProhibited(ctx: CheckerContext): CheckerOutcome {
  const params = ctx.checkPoint.checker?.params ?? {};
  const terms = Array.isArray(params.terms)
    ? params.terms.filter((term): term is string => typeof term === 'string' && term.trim().length > 0)
    : [];
  if (terms.length === 0) {
    return passOutcome(ctx, { terms: 0, matched: [] });
  }
  const text = ctx.structure.text;
  const findings: CheckerOutcome['findings'] = [];
  const matchedTerms: string[] = [];
  for (const term of terms) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(term, from);
      if (at < 0) break;
      from = at + Math.max(1, term.length);
      const line = lineRangeAt(text, at);
      const anchor = anchorForRange(ctx.structure, ctx.clauses, line.start, line.end);
      const quote = text.slice(anchor.charStart, anchor.charEnd);
      if (!matchedTerms.includes(term)) matchedTerms.push(term);
      findings.push({
        quote,
        anchor,
        rationale: `命中禁用/高风险措辞「${term}」，需改写为明确、可执行且权责对等的约定。`,
        details: { term, offset: at },
      });
      break; // 每个措辞取首个命中即可，避免同一句重复刷屏
    }
  }
  if (findings.length === 0) {
    return passOutcome(ctx, { terms: terms.length, matched: [] });
  }
  const first = findings[0]!;
  return {
    status: 'fail',
    quote: first.quote,
    anchor: first.anchor,
    details: { matchedTerms },
    findings,
  };
}
