import type { CheckerContext, CheckerOutcome } from '../types.js';
import { signatureTailAnchor, unlocatedEvidence } from '../extract-elements.js';

export function passOutcome(
  ctx: Pick<CheckerContext, 'structure' | 'clauses'>,
  details: Record<string, unknown>,
): CheckerOutcome {
  const tail = signatureTailAnchor(ctx.structure, ctx.clauses) ?? unlocatedEvidence();
  return { status: 'pass', quote: tail.quote, anchor: tail.anchor, details, findings: [] };
}

export function unknownOutcome(
  ctx: Pick<CheckerContext, 'structure' | 'clauses'>,
  details: Record<string, unknown>,
): CheckerOutcome {
  const tail = signatureTailAnchor(ctx.structure, ctx.clauses) ?? unlocatedEvidence();
  return { status: 'unknown', quote: tail.quote, anchor: tail.anchor, details, findings: [] };
}
